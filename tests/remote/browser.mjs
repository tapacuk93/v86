#!/usr/bin/env node
// The remote split end to end in a real browser, over HTTP/3.
//
//   CHROME=/path/to/chrome tests/remote/browser.mjs [synthetic|kolibri]
//
// synthetic: a scene with known content (tests/remote/synthetic-host.mjs).
//   Checks that the page and every module arrived over h3, the link is
//   WebTransport, full-motion content was sent as video and decoded with
//   WebCodecs, and that afterwards the canvas equals the machine's
//   framebuffer pixel for pixel (the lossless refresh replaced the video).
// kolibri: a real emulator (tools/remote-server.mjs) whose floppy the browser
//   provides, fetched from the edge over HTTP/3 range requests and served to
//   the machine over WebTransport streams. Checks the guest reaches graphics.
//
// Chrome for Testing: npx @puppeteer/browsers install chrome@stable

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import assert from "node:assert/strict";

const root = url.fileURLToPath(new URL("../..", import.meta.url));
const CHROME = process.env.CHROME;
if(!CHROME || !fs.existsSync(CHROME))
{
    console.error("set CHROME to a chrome binary (npx @puppeteer/browsers install chrome@stable)");
    process.exit(1);
}
const scenario = process.argv[2] || "synthetic";
const ADDR = "127.0.0.1:" + (process.env.PORT || 8443);
const SOCKET = root + "build/test-remote.sock";
const children = [];
process.on("exit", () => children.forEach(c => c.kill("SIGKILL")));
process.on("SIGINT", () => process.exit(1));

function run(cmd, args, label)
{
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    const on = d =>
    {
        out += d;
        if(process.env.VERBOSE) process.stderr.write(`[${label}] ${d}`);
    };
    child.stdout.on("data", on);
    child.stderr.on("data", on);
    child.output = () => out;
    return child;
}

async function until(what, fn, seconds = 60)
{
    const end = Date.now() + seconds * 1000;
    for(;;)
    {
        const v = await fn();
        if(v) return v;
        if(Date.now() > end) throw new Error("timed out waiting for " + what);
        await new Promise(r => setTimeout(r, 250));
    }
}

// --- the machine side ---

let edge;
if(scenario === "synthetic")
{
    run("node", [root + "tests/remote/synthetic-host.mjs", SOCKET], "host");
    await until("synthetic host", () => fs.existsSync(SOCKET), 10);
    edge = run(root + "build/h3-edge", ["-listen", ADDR, "-root", root, "-backend", SOCKET], "edge");
}
else
{
    const host = run("node", [root + "tools/remote-server.mjs", "--client-disk", "fda",
        "--wasm", process.env.WASM || root + "build/v86-nolm.wasm",
        "--memory", "64", "--vga-memory", "8", "--h3", ADDR, "--socket", SOCKET], "host");
    edge = host;
}
const spki = (await until("edge certificate", () => edge.output().match(/ignore-certificate-errors-spki-list=(\S+)/), 15))[1];

// --- the browser ---

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "v86-chrome-"));
const debug_port = 9300 + (process.pid % 500);
run(CHROME, [
    "--headless=new", "--no-first-run", "--no-default-browser-check",
    "--user-data-dir=" + profile,
    "--remote-debugging-port=" + debug_port,
    // HTTP/3 straight away for this origin, trusting the edge's self-signed certificate
    "--enable-quic", "--origin-to-force-quic-on=" + ADDR,
    "--ignore-certificate-errors-spki-list=" + spki,
    "--autoplay-policy=no-user-gesture-required",
    "about:blank",
], "chrome");

const version = await until("chrome devtools", async () =>
{
    try { return await (await fetch(`http://127.0.0.1:${debug_port}/json/version`)).json(); }
    catch(e) { return null; }
}, 30);

const cdp = new WebSocket(version.webSocketDebuggerUrl);
await new Promise(r => cdp.addEventListener("open", r, { once: true }));
let next_id = 1;
const pending = new Map();
const console_lines = [];
cdp.addEventListener("message", e =>
{
    const msg = JSON.parse(e.data);
    if(msg.id && pending.has(msg.id))
    {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
    if(msg.method === "Runtime.consoleAPICalled" || msg.method === "Runtime.exceptionThrown")
    {
        const line = msg.method === "Runtime.exceptionThrown"
            ? "exception: " + JSON.stringify(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
            : msg.params.args.map(a => a.value ?? a.description).join(" ");
        console_lines.push(line);
        if(process.env.VERBOSE) console.error("[page]", line);
    }
});
function send(method, params = {}, session_id)
{
    const id = next_id++;
    cdp.send(JSON.stringify({ id, method, params, sessionId: session_id }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

const page_url = `https://${ADDR}/examples/remote.html?manual`;
const target_id = (await send("Target.createTarget", { url: "about:blank" })).targetId;
const session_id = (await send("Target.attachToTarget", { targetId: target_id, flatten: true })).sessionId;
await send("Runtime.enable", {}, session_id);
await send("Page.enable", {}, session_id);
await send("Page.navigate", { url: page_url }, session_id);

async function evaluate(expression, timeout = 60)
{
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: timeout * 1000 }, session_id);
    if(r.exceptionDetails) throw new Error("page: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
}

try
{
    await until("the page", () => evaluate("typeof window.start_remote === 'function'").catch(() => false), 30);

    // every transfer the page made so far: the document and its modules
    const protocols = await evaluate(`[performance.getEntriesByType("navigation")[0].nextHopProtocol,
        ...performance.getEntriesByType("resource").map(r => r.nextHopProtocol)]`);
    const counts = {};
    for(const p of protocols) counts[p] = (counts[p] || 0) + 1;
    console.log("page transfers by protocol:", JSON.stringify(counts));
    assert(protocols.every(p => p === "h3"), "not everything came over HTTP/3: " + JSON.stringify(counts));

    if(scenario === "synthetic") await synthetic();
    else await kolibri();

    const after = await evaluate(`performance.getEntriesByType("resource").map(r => r.nextHopProtocol)`);
    assert(after.every(p => p === "h3"), "a later transfer was not HTTP/3");
    console.log(`ok - ${scenario}: ${after.length + 1} http transfers, all h3`);
}
catch(e)
{
    console.error("FAILED:", e.message);
    console.error(console_lines.slice(-20).join("\n"));
    process.exitCode = 1;
}
finally
{
    cdp.close();
    process.exit();
}

async function synthetic()
{
    await evaluate("start_remote({}).then(() => true)");
    const welcome = await evaluate("emulator.ready.then(w => w)");
    assert(!welcome.error, welcome.error);
    assert.equal(await evaluate("emulator.view.supports_video()"), true, "WebCodecs not available in this browser");

    await until("first frame", () => evaluate("emulator.view.stats.frames > 0"), 20);
    const t0 = Date.now();
    await evaluate("emulator.session.call('start_motion')");
    await new Promise(r => setTimeout(r, (+process.env.MOTION_SECONDS || 4) * 1000));
    const s = await evaluate("({ ...emulator.view.stats, bytes: emulator.session.bytes_received })");
    const motion_secs = (Date.now() - t0) / 1000;

    // after the motion: video episode over, canvas back to exact pixels
    const diff = await until("canvas to equal the machine's framebuffer", () => evaluate(`(async () =>
    {
        const frame = await emulator.session.call("frame");
        const canvas = document.querySelector("#screen_container canvas");
        const pixels = new Uint32Array(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.buffer);
        if(pixels.length !== frame.length) return false;
        let diff = 0;
        for(let i = 0; i < frame.length; i++) if(pixels[i] !== frame[i]) diff++;
        return diff === 0 ? "equal" : false;
    })()`), 15);
    assert.equal(diff, "equal");

    const host = await evaluate("emulator.stats()");
    console.log(`video: ${s.video_frames} frames decoded by WebCodecs (${(s.video_frames / motion_secs).toFixed(1)} fps), ` +
        `${host.video_episodes} episode(s), then lossless refresh: canvas equals the machine pixel for pixel`);
    assert(s.video_frames >= 20 * (+process.env.MOTION_SECONDS || 4) * 0.5, "too few video frames: " + s.video_frames);
}

async function kolibri()
{
    // the browser provides the floppy: fetched over HTTP/3 range requests,
    // served to the machine over WebTransport streams
    await evaluate(`(async () =>
    {
        const { HttpBackend } = await import("/src/remote/block.js");
        await start_remote({ fda: await HttpBackend.open("/images/kolibri.img") });
        return true;
    })()`);
    const welcome = await evaluate("emulator.ready.then(w => w)");
    assert(!welcome.error, welcome.error);
    await until("graphical mode", () => evaluate("emulator.view.width >= 640"), 90);
    await new Promise(r => setTimeout(r, 10000));
    const r = await evaluate(`(() =>
    {
        const canvas = document.querySelector("#screen_container canvas");
        const px = new Uint32Array(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.buffer);
        let lit = 0;
        for(const p of px) if((p & 0xFFFFFF) !== 0) lit++;
        return { w: canvas.width, h: canvas.height, lit, frames: emulator.view.stats.frames, bytes: emulator.session.bytes_received };
    })()`);
    console.log(`kolibri: ${r.w}x${r.h}, ${r.lit} lit pixels, ${r.frames} frames, ${(r.bytes / 1024).toFixed(0)} kB received`);
    assert(r.lit > 10000, "screen is blank");
    const disk_fetches = await evaluate(`performance.getEntriesByType("resource").filter(r => r.name.includes("kolibri.img")).map(r => r.nextHopProtocol)`);
    console.log(`floppy: ${disk_fetches.length} range requests, protocols ${[...new Set(disk_fetches)].join(",")}`);
    assert(disk_fetches.length > 0 && disk_fetches.every(p => p === "h3"));
}

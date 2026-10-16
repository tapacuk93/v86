#!/usr/bin/env node
// End to end test of the remote split: a machine served over a real websocket
// to a viewer in the same process, checked from the viewer's side.
//
//   1. text mode: linux4.iso boots, and the viewer's replayed text screen
//      matches the machine's
//   2. graphics: kolibri.img (floppy) reaches its desktop, and the viewer's
//      framebuffer equals the machine's pixel for pixel
//   3. a disk provided by the viewer: linux4.iso served from the viewer side
//
// Needs images/linux4.iso and images/kolibri.img (see .github/workflows/ci.yml)
// and build/v86.wasm.

import http from "node:http";
import url from "node:url";
import assert from "node:assert/strict";

process.on("unhandledRejection", e => { throw e; });

globalThis.DEBUG = false;
globalThis.ImageData ??= class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

const root = url.fileURLToPath(new URL("../..", import.meta.url));
const { V86 } = await import(root + "src/main.js");
const { RemoteHost } = await import(root + "src/remote/host.js");
const { accept_websocket } = await import(root + "src/remote/link.js");
const { attach_websocket_server } = await import(root + "src/remote/node_ws_server.js");
const { BlockBuffer, FileBackend } = await import(root + "src/remote/block.js");
const { RemoteV86 } = await import(root + "src/remote/client.js");

const WASM = process.env.WASM || root + "build/v86.wasm";
const TIMEOUT = +process.env.TIMEOUT || 120;

function base_options()
{
    return {
        wasm_path: WASM,
        bios: { url: root + "bios/seabios.bin" },
        vga_bios: { url: root + "bios/vgabios.bin" },
        memory_size: 64 * 1024 * 1024,
        vga_memory_size: 8 * 1024 * 1024,
        autostart: true,
    };
}

async function serve(host)
{
    const server = http.createServer();
    attach_websocket_server(server, t => host.attach(accept_websocket(t)));
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    return { server, url: "ws://127.0.0.1:" + server.address().port + "/ws" };
}

async function until(what, fn, seconds = TIMEOUT)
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

async function test_text(client_disk)
{
    const name = client_disk ? "disk from the viewer" : "text mode";
    const options = base_options();
    const host_options = {};
    if(client_disk) host_options.client_disks = ["cdrom"];
    else options.cdrom = new BlockBuffer(await FileBackend.open(root + "images/linux4.iso", { readonly: true }));

    const host = new RemoteHost(V86, options, host_options);
    const { server, url } = await serve(host);
    const disks = client_disk ? { cdrom: await FileBackend.open(root + "images/linux4.iso", { readonly: true }) } : {};
    const viewer = new RemoteV86({ url, disks, reconnect: false });
    const welcome = await viewer.ready;
    assert(!welcome.error, welcome.error);

    const t0 = Date.now();
    try
    {
        await until("a shell prompt", () =>
            viewer.screen_adapter.get_text_screen().some(line => /~%|\/root%|# $/.test(line)));
    }
    catch(e)
    {
        console.log("viewer:\n" + viewer.screen_adapter.get_text_screen().join("\n"));
        console.log("machine:\n" + host.screen.get_text_screen().join("\n"));
        console.log(host.stats());
        throw e;
    }
    const local = viewer.screen_adapter.get_text_screen();
    const remote = await viewer.get_text_screen();
    assert.deepEqual(local, remote, "viewer and machine disagree about the text screen");
    console.log(`ok - ${name}: prompt after ${((Date.now() - t0) / 1000).toFixed(1)}s, ${viewer.session.bytes_received} bytes received`);

    viewer.destroy();
    host.destroy();
    server.close();
}

async function test_graphics()
{
    const options = base_options();
    options.fda = new BlockBuffer(await FileBackend.open(root + "images/kolibri.img", { readonly: true }));
    const host = new RemoteHost(V86, options);
    const { server, url } = await serve(host);
    const viewer = new RemoteV86({ url, reconnect: false });
    await viewer.ready;

    const t0 = Date.now();
    await until("graphical mode", () => viewer.view.width >= 640);
    // kolibri boots straight to its desktop; give it time to draw it, then
    // wait for the stream to go quiet and compare
    await new Promise(r => setTimeout(r, 15000));
    // freeze the machine so the picture stops changing, let the stream drain, then compare
    await viewer.stop();
    let diff = -1;
    await until("viewer to converge", () =>
    {
        const shadow = host.screen.shadow;
        const px = viewer.view.pixels;
        if(!px || px.length !== shadow.length) return false;
        diff = 0;
        for(let i = 0; i < px.length; i++) if(px[i] !== shadow[i]) diff++;
        return diff === 0;
    }, 10).catch(e =>
    {
        console.log("pixels differing:", diff, "viewer", viewer.view.width, viewer.view.height, "machine", host.screen.width, host.screen.height);
        throw e;
    });

    let nonblack = 0;
    for(const p of viewer.view.pixels) if((p & 0xFFFFFF) !== 0) nonblack++;
    assert(nonblack > 1000, "the screen is blank");

    const s = await viewer.stats();
    console.log(`ok - graphics: ${viewer.view.width}x${viewer.view.height} after ${((Date.now() - t0) / 1000).toFixed(1)}s, ` +
        `${s.frames} frames, ${(s.raw_bytes / 1024).toFixed(0)} kB raw -> ${(s.sent_bytes / 1024).toFixed(0)} kB sent, ` +
        `encode ${(s.encode_ms / Math.max(1, s.frames)).toFixed(1)} ms/frame`);

    viewer.destroy();
    host.destroy();
    server.close();
}

const only = process.argv[2];
if(!only || only === "text") await test_text(false);
if(!only || only === "graphics") await test_graphics();
if(!only || only === "client-disk") await test_text(true);
process.exit(0);

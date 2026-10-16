#!/usr/bin/env node
// Headless viewer for tools/remote-server.mjs: connects like a browser would,
// replays the screen, and reports what a viewer sees - frame rate, bytes,
// and a png of the screen every few seconds. For measuring the link and
// driving a boot without a browser.
//
// Usage:
//   tools/remote-viewer.mjs ws://127.0.0.1:8086/ws [seconds]
//
// Environment:
//   OUT=dir         where screenshots go (default build/remote-viewer)
//   SHOT_EVERY=n    seconds between screenshots (default 10)
//   KEYS_EVERY=n    press enter every n seconds (a boot manager waiting for a key)
//   KEYS_UNTIL=n    ...but only for the first n seconds (default: always)

import fs from "node:fs";
import zlib from "node:zlib";
import url from "node:url";

globalThis.DEBUG = false;
const root = url.fileURLToPath(new URL("..", import.meta.url));
const { RemoteV86 } = await import(root + "src/remote/client.js");

const ws_url = process.argv[2] || "ws://127.0.0.1:8086/ws";
const seconds = +process.argv[3] || 0;
const OUT = process.env.OUT || root + "build/remote-viewer";
const SHOT_EVERY = +process.env.SHOT_EVERY || 10;
const KEYS_EVERY = +process.env.KEYS_EVERY || 0;
const KEYS_UNTIL = +process.env.KEYS_UNTIL || Infinity;
fs.mkdirSync(OUT, { recursive: true });

const viewer = new RemoteV86({ url: ws_url, reconnect: true });
const welcome = await viewer.ready;
if(welcome.error)
{
    console.error(welcome.error);
    process.exit(1);
}

const start = Date.now();
const elapsed = () => (Date.now() - start) / 1000;

// frame intervals, for the distribution rather than just the mean
let intervals = [];
let last_frame = 0;
viewer.view.on_frame = () =>
{
    const now = performance.now();
    if(last_frame) intervals.push(now - last_frame);
    last_frame = now;
};

let frames = 0, bytes = 0;
setInterval(async () =>
{
    const f = viewer.view.stats.frames, b = viewer.session ? viewer.session.bytes_received : bytes;
    const sorted = intervals.sort((a, b) => a - b);
    const p = q => sorted.length ? sorted[Math.min(sorted.length - 1, sorted.length * q | 0)].toFixed(0) : "-";
    let line = `${elapsed().toFixed(0)}s ${viewer.view.width ? viewer.view.width + "x" + viewer.view.height : "text"} ` +
        `fps=${f - frames} kB/s=${((b - bytes) / 1024).toFixed(0)} interval p50=${p(0.5)}ms p95=${p(0.95)}ms`;
    intervals = [];
    frames = f; bytes = b;
    try
    {
        const s = await viewer.stats();
        line += ` mips=${s.mips === undefined ? "?" : s.mips}`;
    }
    catch(e) {}
    console.log(line);
}, 1000);

function png(width, height, rgba)
{
    const raw = Buffer.alloc((width * 4 + 1) * height);
    for(let y = 0; y < height; y++)
    {
        raw[y * (width * 4 + 1)] = 0;
        Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
    }
    const crc_table = new Int32Array(256).map((_, n) => { let c = n; for(let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
    const crc = buf => { let c = -1; for(const b of buf) c = crc_table[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
    const chunk = (type, data) =>
    {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type), data]);
        const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
        return Buffer.concat([len, td, c]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

let shot = 0;
setInterval(() =>
{
    const img = viewer.view.get_image();
    const t = elapsed().toFixed(0);
    if(img && viewer.view.width)
    {
        fs.writeFileSync(`${OUT}/screen-${String(shot++).padStart(4, "0")}-${t}s.png`, png(img.width, img.height, img.data));
    }
    else
    {
        fs.writeFileSync(`${OUT}/screen-${String(shot++).padStart(4, "0")}-${t}s.txt`, viewer.screen_adapter.get_text_screen().join("\n"));
    }
}, SHOT_EVERY * 1000);

if(KEYS_EVERY)
{
    setInterval(() =>
    {
        if(elapsed() < KEYS_UNTIL) viewer.keyboard_send_scancodes([0x1C, 0x9C]);
    }, KEYS_EVERY * 1000);
}

if(seconds)
{
    setTimeout(() => { viewer.destroy(); process.exit(0); }, seconds * 1000);
}

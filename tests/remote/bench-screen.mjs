#!/usr/bin/env node
// What frame rate the screen path sustains, without an emulator: a synthetic
// framebuffer changes every tick and goes through the whole pipeline - tile
// diff, compression, the link, decompression, replay into an adapter, ack.
//
//   tests/remote/bench-screen.mjs [width height seconds]
//
// Scenes (SCENE=):
//   desktop  a window dragged across a ui-like background (small dirty area)
//   scroll   the whole screen scrolls by one line per frame (every tile changes)
//   video    a quarter of the screen is noise (incompressible)

import url from "node:url";

globalThis.DEBUG = false;
const root = url.fileURLToPath(new URL("../..", import.meta.url));
const { RemoteScreenAdapter } = await import(root + "src/remote/screen_host.js");
const { ScreenView } = await import(root + "src/remote/screen_view.js");
const { Session } = await import(root + "src/remote/link.js");
const { WsMux } = await import(root + "src/remote/mux.js");
const { DummyScreenAdapter } = await import(root + "src/browser/dummy_screen.js");

const W = +process.argv[2] || 1024;
const H = +process.argv[3] || 768;
const SECONDS = +process.argv[4] || 5;
const SCENE = process.env.SCENE || "scroll";
const FPS = +process.env.FPS || 60;

// an in-memory link that still copies, as a socket would
function pair()
{
    const a = { onmessage: null, onclose: null, close() {} };
    const b = { onmessage: null, onclose: null, close() {} };
    a.send = bytes => { const c = bytes.slice(); globalThis.setImmediate(() => b.onmessage(c)); };
    b.send = bytes => { const c = bytes.slice(); globalThis.setImmediate(() => a.onmessage(c)); };
    const viewer = new Session(new WsMux(a, true), true);
    return [new Session(new WsMux(b, false), false), viewer];
}

const [machine_side, viewer_side] = pair();
const VIDEO = !!+process.env.VIDEO;
const host = new RemoteScreenAdapter({ video: VIDEO ? {} : false });
host.set_mode(true);
host.set_size_graphical(W, H, W, H);
host.attach(machine_side, { video: VIDEO });
const view = new ScreenView(new DummyScreenAdapter(), viewer_side);
// node cannot decode h264: count the chunks and ack them as a decoder would
let video_frames = 0, video_bytes = 0;
view.video_start = async () => {};
view.video_chunk = ([key, data]) => { video_frames++; video_bytes += data.length; viewer_side.send("v:ack", null); };
view.video_end = async () => {};

const data = new Uint8ClampedArray(W * H * 4);
const px = new Uint32Array(data.buffer);
const image_data = { data, width: W, height: H };

// background: ui-like, flat areas and some gradients
for(let y = 0; y < H; y++)
{
    for(let x = 0; x < W; x++)
    {
        const band = (y >> 5) & 1;
        px[y * W + x] = 0xFF000000 | (band ? 0x3a6ea5 : (x * 255 / W) << 8 | 0x202020);
    }
}
const background = px.slice();

let frame = 0;
let seed = 1;
function draw()
{
    frame++;
    if(SCENE === "scroll")
    {
        px.copyWithin(0, W, W * H);
        for(let x = 0; x < W; x++) px[(H - 1) * W + x] = 0xFF000000 | ((x + frame) * 2654435761 >>> 8) & 0xFFFFFF;
        return [0, H];
    }
    if(SCENE === "video")
    {
        for(let y = H / 4; y < H * 3 / 4; y++)
        {
            for(let x = W / 4; x < W * 3 / 4; x++)
            {
                seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
                px[y * W + x] = 0xFF000000 | seed & 0xFFFFFF;
            }
        }
        return [H / 4, H * 3 / 4];
    }
    // desktop: a 300x200 window moving diagonally
    px.set(background);
    const wx = (frame * 7) % (W - 300), wy = (frame * 3) % (H - 200);
    for(let y = wy; y < wy + 200; y++)
    {
        for(let x = wx; x < wx + 300; x++)
        {
            px[y * W + x] = y < wy + 20 ? 0xFF7a4a1a : ((x ^ y) & 8 ? 0xFFF0F0F0 : 0xFFE0E0E0);
        }
    }
    return [0, H];
}

const start = performance.now();
let ticks = 0;
const timer = setInterval(() =>
{
    ticks++;
    const [y0, y1] = draw();
    host.update_buffer([{ image_data, screen_x: 0, screen_y: y0, buffer_x: 0, buffer_y: y0, buffer_width: W, buffer_height: y1 - y0 }]);
    host.flush();
}, 1000 / FPS);

setTimeout(() =>
{
    clearInterval(timer);
    if(process.env.DEBUG_VIDEO)
    {
        const v = [...host.viewers][0];
        console.log("video state", v.video_state, "in flight", v.video_in_flight, "encoder", v.video && { in: v.video.frames_in, out: v.video.chunks_out });
    }
    const secs = (performance.now() - start) / 1000;
    const s = host.stats;
    console.log(`${SCENE} ${W}x${H}: produced ${(ticks / secs).toFixed(1)}/s, ` +
        `delivered ${(view.stats.frames / secs).toFixed(1)} fps, ` +
        `${(s.sent_bytes / secs / 1024 / 1024).toFixed(2)} MB/s on the wire ` +
        `(${(s.raw_bytes / Math.max(1, s.sent_bytes)).toFixed(1)}x), ` +
        `encode ${(s.encode_ms / Math.max(1, s.frames)).toFixed(1)} ms/frame, ` +
        `decode ${(view.stats.decode_ms / Math.max(1, view.stats.frames)).toFixed(1)} ms/frame` +
        (VIDEO ? `, video ${(video_frames / secs).toFixed(1)} fps ${(video_bytes / secs / 1024).toFixed(0)} kB/s in ${s.video_episodes} episode(s)` : ""));
    process.exit(0);
}, SECONDS * 1000);

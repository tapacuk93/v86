#!/usr/bin/env node
// A machine side without an emulator, for testing the viewer path in a real
// browser: it plays a scene into a RemoteScreenAdapter and serves it through
// h3-edge exactly as tools/remote-server.mjs would.
//
//   tests/remote/synthetic-host.mjs SOCKET [scene]
//
// Scenes: "motion" scrolls the whole screen for MOTION_SECONDS (default 4),
// which should go out as video, then holds still, which should end the video
// episode with a lossless refresh. rpc "frame" returns the shadow
// framebuffer, so a test can compare what the browser shows with it.

import url from "node:url";

globalThis.DEBUG = false;
const root = url.fileURLToPath(new URL("../..", import.meta.url));
const { RemoteScreenAdapter } = await import(root + "src/remote/screen_host.js");
const { Session } = await import(root + "src/remote/link.js");
const { listen_edge } = await import(root + "src/remote/edge_bridge.js");

const socket = process.argv[2];
const W = 1024, H = 768;
const MOTION_SECONDS = +process.env.MOTION_SECONDS || 4;

const screen = new RemoteScreenAdapter({ video: process.env.NO_VIDEO ? false : {} });
screen.set_mode(true);
screen.set_size_graphical(W, H, W, H);

const data = new Uint8ClampedArray(W * H * 4);
const px = new Uint32Array(data.buffer);
for(let y = 0; y < H; y++)
{
    for(let x = 0; x < W; x++)
    {
        px[y * W + x] = 0xFF000000 | ((x ^ y) & 0xFF) << 16 | (y & 0xFF) << 8 | (x & 0xFF);
    }
}
const image_data = { data, width: W, height: H };

let start = 0;
let frame = 0;
screen.start(() =>
{
    if(!start || screen.viewers.size === 0) return;
    if(performance.now() - start < MOTION_SECONDS * 1000)
    {
        frame++;
        px.copyWithin(0, W * 4, W * H);
        for(let y = H - 4; y < H; y++)
        {
            for(let x = 0; x < W; x++) px[y * W + x] = 0xFF000000 | ((x * 3 + frame * 7) & 0xFF) << 8 | ((y + frame) & 0xFF);
        }
        screen.update_buffer([{ image_data, screen_x: 0, screen_y: 0, buffer_x: 0, buffer_y: 0, buffer_width: W, buffer_height: H }]);
    }
}, 60);

listen_edge(socket, mux =>
{
    const session = new Session(mux, false);
    session.on("hello", hello =>
    {
        screen.attach(session, { video: !!hello.video });
        screen.update_buffer([{ image_data, screen_x: 0, screen_y: 0, buffer_x: 0, buffer_y: 0, buffer_width: W, buffer_height: H }]);
        session.handle("stats", () => Object.assign({ mips: 0 }, screen.stats));
        session.handle("frame", () => screen.shadow.slice());
        session.handle("start_motion", () => { start = performance.now(); return true; });
        session.send("welcome", { running: true, disks: [] });
    });
});
console.log("synthetic host on " + socket);

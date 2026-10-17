#!/usr/bin/env node
// Run a v86 machine here and serve it to browsers: the machine (cpu, devices,
// disks) runs in this process, the browser shows the screen, plays the audio
// and sends input. See src/remote/host.js.
//
// Everything goes over HTTP/3: tools/h3-edge (started from here) serves the
// page, its modules and the disk images over HTTP/3, and carries the live
// link as WebTransport, with the screen, audio, input and each disk request
// on streams of their own.
//
// Usage:
//   make release-with-long-mode               (or build/v86.wasm for 32-bit guests)
//   (cd tools/h3-edge && go build -o ../../build/h3-edge .)
//   tools/remote-server.mjs --cdrom ~/Downloads/Win10.iso --memory 1024 --acpi
//
// then open the printed https url in a browser; with the default self-signed
// certificate, Chrome needs the two flags that are printed.
//
// Options:
//   --cdrom/--hda/--hdb/--fda/--fdb PATH   disk image on this machine
//   --client-disk SLOT                     the first browser provides this slot's image
//                                          (picked in the page); boot waits for it
//   --writable                             write hard disks through to their files
//                                          (default: writes stay in memory)
//   --memory MB        guest memory (default 512)
//   --vga-memory MB    (default 32)
//   --acpi             enable acpi and the apic (64-bit windows needs it)
//   --fps N            screen updates per second (default 60)
//   --no-video         never send lossy video, lossless tiles only
//   --video-encoder E  libx264 (default) or h264_videotoolbox
//   --crf N            libx264 quality, lower is better (default 24)
//   --wasm PATH        (default build/v86.wasm)
//   --h3 ADDR          HTTP/3 address (default 127.0.0.1:8443)
//   --cert/--key PEM   certificate for --h3 (default: self-signed, 13 days)
//   --no-edge          do not start h3-edge (run it yourself against --socket)
//   --socket PATH      unix socket h3-edge connects to (default build/remote.sock)
//   --ws-port N        also serve a websocket fallback on this port (http/1.1)
//   --debug            use the debug js (assertions on)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { spawn } from "node:child_process";

const root = path.resolve(url.fileURLToPath(new URL(".", import.meta.url)), "..");

const args = process.argv.slice(2);
const opt = { client_disks: [], video: {} };
for(let i = 0; i < args.length; i++)
{
    const a = args[i];
    const value = () => args[++i];
    switch(a)
    {
        case "--cdrom": case "--hda": case "--hdb": case "--fda": case "--fdb":
            opt[a.slice(2)] = value(); break;
        case "--client-disk": opt.client_disks.push(value()); break;
        case "--writable": opt.writable = true; break;
        case "--memory": opt.memory = +value(); break;
        case "--vga-memory": opt.vga_memory = +value(); break;
        case "--acpi": opt.acpi = true; break;
        case "--fps": opt.fps = +value(); break;
        case "--no-video": opt.video = false; break;
        case "--video-encoder": opt.video.encoder = value(); break;
        case "--crf": opt.video.crf = +value(); break;
        case "--wasm": opt.wasm = value(); break;
        case "--h3": opt.h3 = value(); break;
        case "--cert": opt.cert = value(); break;
        case "--key": opt.key = value(); break;
        case "--no-edge": opt.no_edge = true; break;
        case "--socket": opt.socket = value(); break;
        case "--ws-port": opt.ws_port = +value(); break;
        case "--debug": opt.debug = true; break;
        default:
            console.error("unknown option " + a);
            process.exit(1);
    }
}

globalThis.DEBUG = !!opt.debug;
// vga.js renders into an ImageData, which node lacks; it only reads these fields
globalThis.ImageData ??= class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

const { V86 } = await import(root + "/src/main.js");
const { RemoteHost } = await import(root + "/src/remote/host.js");
const { Session, accept_websocket } = await import(root + "/src/remote/link.js");
const { attach_websocket_server } = await import(root + "/src/remote/node_ws_server.js");
const { listen_edge } = await import(root + "/src/remote/edge_bridge.js");
const { BlockBuffer, FileBackend } = await import(root + "/src/remote/block.js");

const v86_options = {
    wasm_path: opt.wasm || root + "/build/v86.wasm",
    bios: { url: root + "/bios/seabios.bin" },
    vga_bios: { url: root + "/bios/vgabios.bin" },
    memory_size: (opt.memory || 512) * 1024 * 1024,
    vga_memory_size: (opt.vga_memory || 32) * 1024 * 1024,
    acpi: !!opt.acpi,
    autostart: true,
};

for(const slot of ["cdrom", "hda", "hdb", "fda", "fdb"])
{
    if(!opt[slot]) continue;
    const readonly = slot === "cdrom" || !opt.writable;
    const backend = await FileBackend.open(opt[slot], { readonly });
    v86_options[slot] = new BlockBuffer(backend);
}

const host = new RemoteHost(V86, v86_options, { client_disks: opt.client_disks, fps: opt.fps, video: opt.video });
if(!host.screen.video && opt.video !== false)
{
    console.log("no ffmpeg with " + (opt.video.encoder || "libx264") + ": lossless tiles only");
}

// --- HTTP/3: the edge terminates QUIC and hands each session to us ---

const socket_path = opt.socket || root + "/build/remote.sock";
listen_edge(socket_path, mux => host.attach(new Session(mux, false)));

let edge = null;
if(!opt.no_edge)
{
    const edge_bin = root + "/build/h3-edge";
    if(!fs.existsSync(edge_bin))
    {
        console.error("build/h3-edge is missing: (cd tools/h3-edge && go build -o ../../build/h3-edge .)");
        process.exit(1);
    }
    const edge_args = ["-listen", opt.h3 || "127.0.0.1:8443", "-root", root, "-backend", socket_path, "-exit-with-stdin"];
    if(opt.cert) edge_args.push("-cert", opt.cert, "-key", opt.key);
    // stdin is a pipe the edge watches: if this process dies however it dies, the edge follows
    edge = spawn(edge_bin, edge_args, { stdio: ["pipe", "inherit", "inherit"] });
    edge.on("exit", code =>
    {
        console.error("h3-edge exited with " + code);
        process.exit(1);
    });
    const stop = () => { edge.kill(); process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    process.on("exit", () => edge.kill());
}

// --- optional websocket fallback, for browsers without WebTransport ---

if(opt.ws_port)
{
    const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    attach_websocket_server(server, transport => host.attach(accept_websocket(transport)), p => p.startsWith("/ws"));
    server.listen(opt.ws_port, "127.0.0.1", () => console.log(`websocket fallback: ws://127.0.0.1:${opt.ws_port}/ws`));
}

if(opt.client_disks.length) console.log("waiting for a browser to provide: " + opt.client_disks.join(", "));

if(process.env.STATS_EVERY)
{
    let last = host.stats();
    setInterval(() =>
    {
        const s = host.stats();
        const dt = +process.env.STATS_EVERY;
        console.log(`${s.width}x${s.height} ${s.graphical ? "gfx" : "text"} ` +
            `tiles fps=${((s.frames - last.frames) / dt).toFixed(1)} ` +
            `video fps=${((s.video_frames - last.video_frames) / dt).toFixed(1)} ` +
            `kB/s=${((s.sent_bytes - last.sent_bytes) / dt / 1024).toFixed(0)} ` +
            `mips=${s.mips} viewers=${s.viewers}`);
        last = s;
    }, +process.env.STATS_EVERY * 1000);
}

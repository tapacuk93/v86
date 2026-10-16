#!/usr/bin/env node
// Run a v86 machine here and serve it to browsers: the machine (cpu, devices,
// disks) runs in this process, the browser shows the screen, plays the audio
// and sends input. See src/remote/host.js.
//
// Usage:
//   make release-with-long-mode    (or build/v86.wasm for 32-bit guests)
//   tools/remote-server.mjs --cdrom ~/Downloads/Win10.iso --memory 1024 --acpi
//   open http://localhost:8086/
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
//   --wasm PATH        (default build/v86.wasm)
//   --port N           (default 8086)
//   --host ADDR        (default 127.0.0.1)
//   --debug            use the debug js (assertions on)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const root = path.resolve(url.fileURLToPath(new URL(".", import.meta.url)), "..");

const args = process.argv.slice(2);
const opt = { client_disks: [] };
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
        case "--wasm": opt.wasm = value(); break;
        case "--port": opt.port = +value(); break;
        case "--host": opt.host = value(); break;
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
const { Session } = await import(root + "/src/remote/link.js");
const { attach_websocket_server } = await import(root + "/src/remote/node_ws_server.js");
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

const host = new RemoteHost(V86, v86_options, { client_disks: opt.client_disks, fps: opt.fps });

const TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".wasm": "application/wasm",
};
const SERVED = ["/examples/", "/src/", "/lib/", "/v86.css"];

const server = http.createServer((req, res) =>
{
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if(p === "/") p = "/examples/remote.html";
    const file = path.join(root, path.normalize(p));
    if(!file.startsWith(root) || !SERVED.some(prefix => p.startsWith(prefix)) || !fs.existsSync(file) || !fs.statSync(file).isFile())
    {
        res.writeHead(404);
        res.end("not found");
        return;
    }
    res.writeHead(200, {
        "content-type": TYPES[path.extname(file)] || "application/octet-stream",
        "cache-control": "no-cache",
    });
    fs.createReadStream(file).pipe(res);
});

attach_websocket_server(server, transport =>
{
    host.attach(new Session(transport));
}, p => p.startsWith("/ws"));

const port = opt.port || 8086;
const bind = opt.host || "127.0.0.1";
server.listen(port, bind, () =>
{
    console.log(`v86 remote: http://${bind === "0.0.0.0" ? "localhost" : bind}:${port}/`);
    if(opt.client_disks.length) console.log("waiting for a browser to provide: " + opt.client_disks.join(", "));
});

if(process.env.STATS_EVERY)
{
    let last = host.stats();
    setInterval(() =>
    {
        const s = host.stats();
        const dt = +process.env.STATS_EVERY;
        console.log(`${s.width}x${s.height} ${s.graphical ? "gfx" : "text"} ` +
            `fps=${((s.frames - last.frames) / dt).toFixed(1)} ` +
            `kB/s=${((s.sent_bytes - last.sent_bytes) / dt / 1024).toFixed(0)} ` +
            `raw kB/s=${((s.raw_bytes - last.raw_bytes) / dt / 1024).toFixed(0)} ` +
            `encode ms/frame=${((s.encode_ms - last.encode_ms) / Math.max(1, s.frames - last.frames)).toFixed(1)} ` +
            `mips=${(((s.instructions - last.instructions) >>> 0) / dt / 1e6).toFixed(1)} viewers=${s.viewers}`);
        last = s;
    }, +process.env.STATS_EVERY * 1000);
}

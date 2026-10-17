#!/usr/bin/env node
// Live migration between two v86 instances over a session (fragments as
// parallel rpc streams), checked from the guest's point of view.
//
//   1. boot linux4.iso on machine A, start a loop that keeps changing memory
//   2. migrate A -> B while that runs: pre-copy rounds, then stop-and-copy
//   3. B must carry on: the screen it shows equals A's at the stop, and a
//      command typed into B runs and prints
//
// Needs images/linux4.iso and a wasm build without long mode (WASM=, default
// build/v86-nolm.wasm): the long mode build advertises prefetchw, which 32-bit
// linux then uses and the 32-bit decoder does not implement.

import url from "node:url";
import assert from "node:assert/strict";

process.on("unhandledRejection", e => { throw e; });

globalThis.DEBUG = false;
globalThis.ImageData ??= class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

const root = url.fileURLToPath(new URL("../..", import.meta.url));
const { V86 } = await import(root + "src/main.js");
const { Session } = await import(root + "src/remote/link.js");
const { WsMux } = await import(root + "src/remote/mux.js");
const { BlockBuffer, FileBackend } = await import(root + "src/remote/block.js");
const { MigrationSource, MigrationTarget, serve_migration_target, migration_sender } = await import(root + "src/remote/migrate.js");

const WASM = process.env.WASM || root + "build/v86-nolm.wasm";
const MEMORY_MB = +process.env.MEMORY || 128;

async function machine(autostart)
{
    const emulator = new V86({
        wasm_path: WASM,
        bios: { url: root + "bios/seabios.bin" },
        vga_bios: { url: root + "bios/vgabios.bin" },
        cdrom: new BlockBuffer(await FileBackend.open(root + "images/linux4.iso", { readonly: true })),
        memory_size: MEMORY_MB * 1024 * 1024,
        vga_memory_size: 8 * 1024 * 1024,
        autostart,
    });
    await new Promise(r => emulator.add_listener("emulator-loaded", r));
    return emulator;
}

async function until(what, fn, seconds = 120)
{
    const end = Date.now() + seconds * 1000;
    for(;;)
    {
        const v = await fn();
        if(v) return v;
        if(Date.now() > end) throw new Error("timed out waiting for " + what);
        await new Promise(r => setTimeout(r, 200));
    }
}

const screen_text = e => e.screen_adapter.get_text_screen().join("\n");
const prompt = e => e.screen_adapter.get_text_screen().some(line => /~%|\/root%|# $/.test(line));

// a session pair in memory, with real stream semantics (WsMux)
function session_pair()
{
    const a = { onmessage: null, onclose: null, close() {} };
    const b = { onmessage: null, onclose: null, close() {} };
    a.send = bytes => { const c = bytes.slice(); globalThis.setImmediate(() => b.onmessage(c)); };
    b.send = bytes => { const c = bytes.slice(); globalThis.setImmediate(() => a.onmessage(c)); };
    return [new Session(new WsMux(a, true), true), new Session(new WsMux(b, false), false)];
}

const A = await machine(true);
await until("a shell prompt on A", () => prompt(A));
console.log("A booted");

// keep the guest busy writing memory and the screen while it moves
A.keyboard_send_text("i=0; while [ $i -lt 400000 ]; do i=$((i+1)); [ $((i % 20000)) = 0 ] && echo tick $i; done; echo loop-$((1+1))-done\n");
await new Promise(r => setTimeout(r, 1500));

const B = await machine(false);
const target = new MigrationTarget(B);
const [source_side, target_side] = session_pair();
serve_migration_target(target_side, async () => target);

let screen_at_stop = null;
const sender = migration_sender(source_side);
const migration = new MigrationSource(A,
    sender.send_fragment,
    async packed =>
    {
        screen_at_stop = screen_text(A);
        // restore without running, so the screens can be compared before B moves on
        return source_side.call("mig.final", packed, false);
    },
    { on_progress: ({ round, bytes }) => console.log(`  round ${round}: ${(bytes / 1024 / 1024).toFixed(1)} MB changed`) });

const stats = await migration.run();
console.log(`migrated: ${stats.rounds.length} passes, ${(stats.total_bytes / 1048576).toFixed(1)} MB of pages ` +
    `(${(stats.wire_bytes / 1048576).toFixed(1)} MB on the wire, ${stats.fragments} fragments), ` +
    `device state ${(stats.state_bytes / 1024).toFixed(0)} kB, ` +
    `downtime ${stats.downtime_ms.toFixed(0)} ms of ${stats.total_ms.toFixed(0)} ms`);

assert.equal(A.is_running(), false, "the source must be stopped");

// the target shows what the source showed when it stopped
assert.equal(screen_text(B), screen_at_stop, "screen differs after migration");
console.log("ok - the target's screen equals the source's at the stop");
await B.run();

// and the guest carries on there: the loop finishes, then a new command runs
await until("the loop to finish on B", () => /loop-2-done/.test(screen_text(B)), 180);
B.keyboard_send_text("echo migrated-$((6*7))\n");
await until("B to answer", () => /migrated-42/.test(screen_text(B)), 30);
console.log("ok - the guest finished its loop on the target and ran a new command there");

A.destroy();
B.destroy();
process.exit(0);

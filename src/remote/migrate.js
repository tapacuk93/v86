// Moving a running machine between two v86 instances (machine side and
// browser side run the same wasm build, so a state taken on one restores on
// the other), with the guest running for nearly all of it.
//
// Iterative pre-copy, as for live migration of virtual machines:
//
//   round 0   every non-zero page of guest memory and the svga framebuffer
//             is sent, in fragments, while the guest keeps running
//   round n   only pages that changed since they were last sent
//   final     once a round is small (or stops shrinking), the source stops,
//             sends the pages still dirty, then the cpu and device state with
//             the memory left out, and the target restores it and runs
//
// Changes are found by hashing pages, so the emulator core needs no dirty
// tracking: within one slice of work a page is hashed and copied together,
// and the guest only runs between slices, so what was sent and the hash
// recorded for it always agree. The work is done in slices that yield to the
// emulator, and fragments go out on parallel streams (each an rpc of its
// own), several in flight at once.
//
// The source side needs: emulator (a V86), and two functions that deliver to
// the target - send_fragment(region, pages, compressed) and send_final(state).

import { compress, decompress } from "./compress.js";
import { BlockBuffer } from "./block.js";

const PAGE = 4096;
const SLICE_PAGES = 2048;           // 8 MB hashed per turn of the event loop
const FRAGMENT_PAGES = 256;         // 1 MB of changed pages per fragment
const MAX_IN_FLIGHT = 8;            // fragments on the wire at once
const MAX_ROUNDS = 12;
const FINAL_BYTES = 4 * 1024 * 1024; // a round this small: stop and finish

// regions: what is pre-copied. Read their arrays fresh every slice: a wasm
// memory growth replaces the views.
function regions(emulator)
{
    const cpu = emulator.v86.cpu;
    const vga = cpu.devices.vga;
    const list = [{ id: 0, get: () => cpu.mem8 }];
    if(vga && vga.svga_memory && vga.svga_memory.length)
    {
        list.push({ id: 1, get: () => vga.svga_memory });
    }
    return list;
}

// two independent 32-bit hashes per page
function hash_pages(bytes, first, count, ha, hb)
{
    const words = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
    for(let p = first, end = first + count; p < end; p++)
    {
        let a = 0x811C9DC5 | 0, b = 0x2545F491 | 0;
        for(let i = p << 10, e = i + 1024; i < e; i++)
        {
            const w = words[i];
            a = Math.imul(a ^ w, 0x01000193);
            b = Math.imul(b + w | 0, 0x5BD1E995) ^ (b >>> 15);
        }
        ha[p] = a;
        hb[p] = b;
    }
}

let zero_hash = null;
function zero_page_hash()
{
    if(!zero_hash)
    {
        const ha = new Int32Array(1), hb = new Int32Array(1);
        hash_pages(new Uint8Array(PAGE), 0, 1, ha, hb);
        zero_hash = [ha[0], hb[0]];
    }
    return zero_hash;
}

// Fragments travel on parallel streams and are applied as they arrive, so a
// page sent in two rounds can see its newer copy land first. Every fragment
// carries the sequence number of the moment its pages were copied, and the
// target keeps, per page, the newest it has applied.
let next_sequence = 1;

function copy_pages(memory, pages)
{
    const raw = new Uint8Array(pages.length * PAGE);
    for(let i = 0; i < pages.length; i++)
    {
        raw.set(memory.subarray(pages[i] * PAGE, (pages[i] + 1) * PAGE), i * PAGE);
    }
    return { indices: new Uint32Array(pages), raw, sequence: next_sequence++ };
}

const yield_to_emulator = () => new Promise(resolve => setTimeout(resolve, 0));

export class MigrationSource
{
    /**
     * @param {Object} emulator  a V86
     * @param {function(number, Uint32Array, Uint8Array, number): Promise} send_fragment  region, pages, data, sequence
     * @param {function(Uint8Array): Promise} send_final
     * @param {{ on_progress: (Function|undefined), max_rounds: (number|undefined), final_bytes: (number|undefined) }=} options
     */
    constructor(emulator, send_fragment, send_final, options = {})
    {
        this.emulator = emulator;
        this.send_fragment = send_fragment;
        this.send_final = send_final;
        this.options = options;
        this.in_flight = new Set();
        this.stats = { rounds: [], total_bytes: 0, wire_bytes: 0, fragments: 0, downtime_ms: 0, total_ms: 0 };

        // what the target has: initially a fresh machine, all zero
        const [za, zb] = zero_page_hash();
        this.regions = regions(emulator).map(r =>
        {
            const pages = r.get().length / PAGE | 0;
            return Object.assign(r, {
                pages,
                sent_a: new Int32Array(pages).fill(za),
                sent_b: new Int32Array(pages).fill(zb),
                ha: new Int32Array(SLICE_PAGES),
                hb: new Int32Array(SLICE_PAGES),
            });
        });
    }

    async run()
    {
        const t0 = performance.now();
        const max_rounds = this.options.max_rounds || MAX_ROUNDS;
        const final_bytes = this.options.final_bytes || FINAL_BYTES;
        let previous = Infinity;

        for(let round = 0; ; round++)
        {
            const bytes = await this.pass(false);
            this.stats.rounds.push(bytes);
            this.options.on_progress && this.options.on_progress({ round, bytes, stats: this.stats });

            const stalled = round > 1 && bytes > previous * 0.9;
            if(bytes <= final_bytes || round + 1 >= max_rounds || stalled) break;
            previous = bytes;
        }

        // stop and copy: the remaining dirty pages, then the state without memory
        const t_stop = performance.now();
        const was_running = this.emulator.is_running();
        await this.emulator.stop();
        // device work still in flight (a disk read completing into guest
        // memory) must land before the last pass, or it lands behind it
        await (this.options.quiesce || (() => BlockBuffer.settle()))();
        const last = await this.pass(true);
        this.stats.rounds.push(last);
        await Promise.all(this.in_flight);

        const state = new Uint8Array(await this.save_state_without_memory());
        const packed = await compress(state);
        this.stats.state_bytes = state.length;
        this.stats.wire_bytes += packed.length;
        await this.send_final(packed);

        this.stats.downtime_ms = performance.now() - t_stop;
        this.stats.total_ms = performance.now() - t0;
        this.stats.was_running = was_running;
        return this.stats;
    }

    /** One pass over every region; returns the bytes found changed. */
    async pass(stopped)
    {
        let changed_bytes = 0;
        for(const r of this.regions)
        {
            for(let first = 0; first < r.pages; first += SLICE_PAGES)
            {
                const count = Math.min(SLICE_PAGES, r.pages - first);
                const memory = r.get();
                // hash the slice into scratch arrays indexed from 0
                hash_pages(memory.subarray(first * PAGE, (first + count) * PAGE), 0, count, r.ha, r.hb);

                // copy every changed page of the slice before anything can
                // yield, so each copy matches the hash recorded for it
                const fragments = [];
                let pages = [];
                for(let i = 0; i < count; i++)
                {
                    const p = first + i;
                    if(r.ha[i] !== r.sent_a[p] || r.hb[i] !== r.sent_b[p])
                    {
                        r.sent_a[p] = r.ha[i];
                        r.sent_b[p] = r.hb[i];
                        pages.push(p);
                        if(pages.length === FRAGMENT_PAGES)
                        {
                            fragments.push(copy_pages(memory, pages));
                            pages = [];
                        }
                    }
                }
                if(pages.length) fragments.push(copy_pages(memory, pages));

                for(const fragment of fragments)
                {
                    changed_bytes += await this.emit(r, fragment);
                }

                // the guest runs between slices (not once it is stopped)
                if(!stopped) await yield_to_emulator();
            }
        }
        return changed_bytes;
    }

    /** Send a copied fragment, keeping at most MAX_IN_FLIGHT on the wire. */
    async emit(region, { indices, raw, sequence })
    {
        while(this.in_flight.size >= MAX_IN_FLIGHT)
        {
            await Promise.race(this.in_flight);
        }
        const job = compress(raw).then(packed =>
        {
            this.stats.wire_bytes += packed.length;
            return this.send_fragment(region.id, indices, packed, sequence);
        });
        const tracked = job.finally(() => this.in_flight.delete(tracked));
        this.in_flight.add(tracked);
        this.stats.fragments++;
        this.stats.total_bytes += raw.length;
        return raw.length;
    }

    async save_state_without_memory()
    {
        const cpu = this.emulator.v86.cpu;
        const vga = cpu.devices.vga;
        const pack = cpu.pack_memory;
        const svga = vga && vga.svga_memory;
        // the memory went over in fragments; leave it out of the state
        cpu.pack_memory = function()
        {
            const page_count = this.mem8.length >> 12;
            return { bitmap: { get_buffer: () => new ArrayBuffer(page_count + 7 >> 3) }, packed_memory: new Uint8Array(0) };
        };
        if(vga) vga.svga_memory = new Uint8Array(0);
        try
        {
            return await this.emulator.save_state();
        }
        finally
        {
            cpu.pack_memory = pack;
            if(vga) vga.svga_memory = svga;
        }
    }
}

export class MigrationTarget
{
    /**
     * @param {Object} emulator  a V86 configured like the source (memory size,
     *   vga memory size, devices, disks), loaded and not running
     */
    constructor(emulator)
    {
        this.emulator = emulator;
        this.regions = null;
        this.stats = { fragments: 0, bytes: 0 };
    }

    /** The source assumes a fresh target is all zero, which a loaded V86 is not (it holds the bios images). */
    prepare()
    {
        if(this.regions) return;
        this.regions = new Map(regions(this.emulator).map(r => [r.id, r]));
        for(const r of this.regions.values())
        {
            r.get().fill(0);
            r.applied = new Float64Array(r.get().length / PAGE | 0);
        }
    }

    async apply_fragment(region_id, pages, packed, sequence)
    {
        const raw = await decompress(packed);
        this.prepare();
        const region = this.regions.get(region_id);
        const memory = region.get();
        for(let i = 0; i < pages.length; i++)
        {
            const p = pages[i];
            // an older copy arriving after a newer one is dropped
            if(region.applied[p] > sequence) continue;
            region.applied[p] = sequence;
            memory.set(raw.subarray(i * PAGE, (i + 1) * PAGE), p * PAGE);
        }
        this.stats.fragments++;
        this.stats.bytes += raw.length;
        return true;
    }

    async finish(packed_state, run = true)
    {
        this.prepare();
        const state = await decompress(packed_state);
        const cpu = this.emulator.v86.cpu;
        const unpack = cpu.unpack_memory;
        // memory is already in place; keep it
        cpu.unpack_memory = function() {};
        try
        {
            await this.emulator.restore_state(state.buffer.slice(state.byteOffset, state.byteOffset + state.byteLength));
        }
        finally
        {
            cpu.unpack_memory = unpack;
        }
        if(run) await this.emulator.run();
        return true;
    }
}

/**
 * Wire a MigrationTarget to a session: the source calls these over rpc,
 * each fragment on a stream of its own.
 */
export function serve_migration_target(session, get_target)
{
    session.handle("mig.fragment", async (region, pages, packed, sequence) => (await get_target()).apply_fragment(region, pages, packed, sequence));
    session.handle("mig.final", async (packed, run) => (await get_target()).finish(packed, run !== false));
}

/** The source side's delivery functions for a session. */
export function migration_sender(session)
{
    return {
        send_fragment: (region, pages, packed, sequence) => session.call("mig.fragment", region, pages, packed, sequence),
        send_final: packed => session.call("mig.final", packed, true),
    };
}

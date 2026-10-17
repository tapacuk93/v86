// Machine side of a remote session: runs a V86 and serves viewers.
//
// The split follows the emulator's own seam. Everything behind the bus and
// the screen adapter (cpu, devices, disks, network) stays here; viewers get
// the adapter end of the bus forwarded, the screen through
// RemoteScreenAdapter, and audio through AudioPump. Nothing in the emulator
// core knows it is being viewed remotely.
//
// The machine can also move: a viewer that asks takes it over by live
// migration (see migrate.js) and runs it itself, and can hand it back. While
// it is away this host keeps serving its disks to it.

import { RemoteScreenAdapter } from "./screen_host.js";
import { AudioPump } from "./audio.js";
import { BlockBuffer, RemoteBackend, serve_blocks } from "./block.js";
import { MigrationSource, MigrationTarget, migration_sender } from "./migrate.js";

import { TO_VIEWER, TO_MACHINE } from "./bus_names.js";
export { TO_VIEWER, TO_MACHINE };

// state a viewer joining later needs replayed
const STICKY = new Set([
    "mouse-enable", "vmware-absolute-mouse", "dac-enable", "dac-disable",
    "dac-tell-sampling-rate", "pcspeaker-enable", "pcspeaker-disable",
    "emulator-started", "emulator-stopped", "screen-set-size",
]);

const DISK_SLOTS = ["hda", "hdb", "cdrom", "fda", "fdb"];

export class RemoteHost
{
    /**
     * @param {Function} V86              the V86 constructor
     * @param {Object} options            V86 options; disks may be BlockBuffers or any buffer object
     * @param {{ client_disks: (Array<string>|undefined), fps: (number|undefined), video: (Object|boolean|undefined) }=} host_options
     *   client_disks: slots whose image the first viewer provides; boot waits for it
     *   video: false to never send lossy video, or encoder options (see video_host.js)
     */
    constructor(V86, options, host_options = {})
    {
        this.V86 = V86;
        this.options = options;
        this.client_disks = new Map();
        for(const slot of host_options.client_disks || [])
        {
            this.client_disks.set(slot, null);
        }
        this.fps = host_options.fps || 60;

        // disks stored here, served to viewers that run the machine themselves
        this.disk_backends = new Map();
        for(const slot of DISK_SLOTS)
        {
            if(options[slot] instanceof BlockBuffer) this.disk_backends.set(slot, options[slot].backend);
        }

        this.sessions = new Set();
        this.sticky = new Map();
        this.emulator = null;
        this.location = "none";         // here | viewer | none
        this.owner = null;              // the session running the machine when it is away
        this.screen = new RemoteScreenAdapter(Object.assign({}, options.screen, { video: host_options.video }));
        this.audio = null;
        this.booted = null;
        this.mips = 0;

        if(!this.client_disks.size)
        {
            this.boot();
        }
    }

    boot()
    {
        if(!this.booted)
        {
            this.booted = this.create_machine(true).then(emulator =>
            {
                this.location = "here";
                return emulator;
            });
        }
        return this.booted;
    }

    /** A V86 wired to the viewers. Resolves once loaded. */
    create_machine(autostart)
    {
        const options = Object.assign({}, this.options, {
            screen: Object.assign({}, this.options.screen, { adapter: this.screen }),
            disable_keyboard: true,
            disable_mouse: true,
            disable_speaker: true,
            autostart,
        });
        for(const slot of DISK_SLOTS)
        {
            // a fresh buffer per machine; the storage behind it is shared
            if(this.disk_backends.has(slot)) options[slot] = new BlockBuffer(this.disk_backends.get(slot));
        }
        for(const [slot, backend] of this.client_disks)
        {
            if(backend) options[slot] = new BlockBuffer(backend);
        }

        const emulator = new this.V86(options);
        this.emulator = emulator;
        emulator.disk_buffers = DISK_SLOTS.map(slot => options[slot]).filter(b => b instanceof BlockBuffer);

        for(const name of TO_VIEWER)
        {
            emulator.add_listener(name, value =>
            {
                if(emulator !== this.emulator) return;
                if(STICKY.has(name)) this.sticky.set(name, value);
                if(name === "emulator-started") this.sticky.delete("emulator-stopped");
                if(name === "emulator-stopped") this.sticky.delete("emulator-started");
                this.broadcast(name, value);
            });
        }

        this.audio && this.audio.destroy();
        this.audio = new AudioPump(emulator.bus, (name, value) => this.broadcast(name, value));

        // emulation speed, so a viewer can tell a slow link from a starved machine
        clearInterval(this.mips_timer);
        let last = 0;
        this.mips_timer = setInterval(() =>
        {
            const cpu = emulator.v86 && emulator.v86.cpu;
            if(!cpu) return;
            const now = cpu.instruction_counter[0] >>> 0;
            this.mips = Math.round(((now - last) >>> 0) / 1e5) / 10;
            last = now;
        }, 1000);

        return new Promise(resolve =>
        {
            emulator.add_listener("emulator-loaded", () =>
            {
                this.screen.start(() =>
                {
                    const e = this.emulator;
                    const vga = this.location === "here" && e && e.v86 && e.v86.cpu.devices.vga;
                    vga && vga.screen_fill_buffer();
                }, this.fps);
                resolve(emulator);
            });
        });
    }

    broadcast(name, value)
    {
        for(const s of this.sessions) s.send(name, value);
    }

    /** Serve a new viewer on this session. */
    attach(session)
    {
        session.on("hello", hello => this.on_hello(session, hello || {}));
        session.onclose(() =>
        {
            this.sessions.delete(session);
            if(this.owner === session)
            {
                // the machine was running in that browser, and is gone with it
                this.owner = null;
                this.location = "none";
            }
        });
        serve_blocks(session, this.disk_backends);
    }

    on_hello(session, hello)
    {
        // disks the viewer offers fill the slots waiting for one
        const offered = new Map((hello.disks || []).map(d => [d.name, d]));
        for(const [slot, backend] of this.client_disks)
        {
            const d = offered.get(slot);
            if(!d) continue;
            if(backend)
            {
                backend.set_session(session);
            }
            else
            {
                const b = new RemoteBackend(slot, d.size, !!d.readonly);
                b.set_session(session);
                this.client_disks.set(slot, b);
            }
        }

        const missing = [...this.client_disks].filter(([, b]) => !b).map(([slot]) => slot);
        if(missing.length && !this.booted)
        {
            session.send("welcome", { error: "waiting for disks: " + missing.join(", ") });
            return;
        }

        this.boot().then(() =>
        {
            this.sessions.add(session);
            this.screen.attach(session, { video: !!hello.video });

            const here = () => this.location === "here" ? this.emulator : null;
            for(const name of TO_MACHINE)
            {
                session.on(name, value => { const e = here(); e && e.bus.send(name, value); });
            }

            const machine = () =>
            {
                const e = here();
                if(!e) throw new Error("the machine is not running here");
                return e;
            };
            session.handle("run", () => machine().run());
            session.handle("stop", () => machine().stop());
            session.handle("restart", () => machine().restart());
            session.handle("save_state", () => machine().save_state());
            session.handle("restore_state", state => machine().restore_state(state));
            session.handle("get_text_screen", () => this.screen.get_text_screen());
            session.handle("stats", () => this.stats());
            session.handle("is_running", () => !!here() && here().is_running());

            session.handle("machine_config", () => this.machine_config());
            session.handle("migrate_to_viewer", () => this.migrate_to_viewer(session));
            this.serve_incoming_migration(session);

            session.send("welcome", {
                running: !!here() && here().is_running(),
                location: this.location,
                disks: DISK_SLOTS.filter(s => this.disk_backends.has(s) || this.client_disks.has(s)),
            });
            for(const [name, value] of this.sticky) session.send(name, value);
        });
    }

    /** What a viewer needs to build an identical machine. */
    machine_config()
    {
        const o = this.options;
        const disks = [];
        for(const [slot, b] of this.disk_backends) disks.push({ slot, size: b.size, readonly: !!b.readonly, where: "host" });
        for(const [slot, b] of this.client_disks) if(b) disks.push({ slot, size: b.size, readonly: !!b.readonly, where: "viewer" });
        return {
            memory_size: o.memory_size,
            vga_memory_size: o.vga_memory_size,
            acpi: !!o.acpi,
            wasm: (o.wasm_path || "v86.wasm").split("/").pop(),
            disks,
        };
    }

    /** Move the running machine to the viewer on this session. */
    async migrate_to_viewer(session)
    {
        if(this.location !== "here") throw new Error("the machine is not here");
        const sender = migration_sender(session);
        const source = new MigrationSource(this.emulator, sender.send_fragment, sender.send_final);
        const stats = await source.run();

        this.location = "viewer";
        this.owner = session;
        const old = this.emulator;
        this.emulator = null;
        this.audio && this.audio.destroy();
        this.audio = null;
        clearInterval(this.mips_timer);
        this.mips = 0;
        // the screen adapter outlives the machine: it serves the next one
        old.screen_adapter = null;
        old.destroy();
        for(const b of old.disk_buffers || []) b.release();
        return stats;
    }

    /** A viewer running the machine may hand it back over this session. */
    serve_incoming_migration(session)
    {
        let target = null;
        session.handle("mig.prepare", async () =>
        {
            if(this.location === "here") throw new Error("the machine is already here");
            const emulator = await this.create_machine(false);
            target = new MigrationTarget(emulator);
            return true;
        });
        session.handle("mig.fragment", (region, pages, packed, sequence) =>
        {
            if(!target) throw new Error("no migration prepared");
            return target.apply_fragment(region, pages, packed, sequence);
        });
        session.handle("mig.final", async (packed, run) =>
        {
            if(!target) throw new Error("no migration prepared");
            await target.finish(packed, false);
            target = null;
            this.location = "here";
            this.owner = null;
            // every viewer gets the screen afresh from the restored machine
            for(const v of this.screen.viewers)
            {
                v.needs_snapshot = true;
                v.resize();
            }
            if(run !== false) await this.emulator.run();
            return true;
        });
    }

    stats()
    {
        const s = this.screen.stats;
        const cpu = this.emulator && this.emulator.v86 && this.emulator.v86.cpu;
        return {
            frames: s.frames,
            tiles: s.tiles,
            video_frames: s.video_frames,
            video_episodes: s.video_episodes,
            raw_bytes: s.raw_bytes,
            sent_bytes: s.sent_bytes,
            encode_ms: s.encode_ms,
            instructions: cpu ? cpu.instruction_counter[0] >>> 0 : 0,
            mips: this.mips,
            location: this.location,
            viewers: this.sessions.size,
            width: this.screen.width,
            height: this.screen.height,
            graphical: this.screen.graphical,
        };
    }

    destroy()
    {
        this.screen.destroy();
        this.audio && this.audio.destroy();
        clearInterval(this.mips_timer);
        this.emulator && this.emulator.destroy();
        for(const s of this.sessions) s.close();
    }
}

export { serve_blocks };

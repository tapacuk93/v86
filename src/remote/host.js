// Machine side of a remote session: runs a V86 and serves viewers.
//
// The split follows the emulator's own seam. Everything behind the bus and
// the screen adapter (cpu, devices, disks, network) stays here; viewers get
// the adapter end of the bus forwarded, the screen through
// RemoteScreenAdapter, and audio through AudioPump. Nothing in the emulator
// core knows it is being viewed remotely.

import { RemoteScreenAdapter } from "./screen_host.js";
import { AudioPump } from "./audio.js";
import { BlockBuffer, RemoteBackend, serve_blocks } from "./block.js";

// emulator -> viewer. Sound blaster data is not here: AudioPump owns it.
export const TO_VIEWER = [
    "emulator-ready", "emulator-loaded", "emulator-started", "emulator-stopped",
    "screen-set-size",
    "serial0-output-byte", "serial1-output-byte", "serial2-output-byte", "serial3-output-byte",
    "virtio-console0-output-bytes",
    "mouse-enable", "vmware-absolute-mouse", "vmware-clipboard-guest",
    "dac-enable", "dac-disable", "dac-tell-sampling-rate",
    "mixer-connect", "mixer-disconnect", "mixer-volume",
    "mixer-gain-left", "mixer-gain-right",
    "mixer-treble-left", "mixer-treble-right", "mixer-bass-left", "mixer-bass-right",
    "pcspeaker-enable", "pcspeaker-disable", "pcspeaker-update",
    "speaker-confirm-initialized",
    "ide-read-start", "ide-read-end", "ide-write-end",
];

// viewer -> emulator. "dac-request-data" is deliberately absent: the pull
// happens here, paced by AudioPump.
export const TO_MACHINE = [
    "keyboard-code", "mouse-click", "mouse-delta", "mouse-wheel", "mouse-absolute",
    "mouse-pointer-lock",
    "serial0-input", "serial1-input", "serial2-input", "serial3-input",
    "virtio-console0-input-bytes", "virtio-console0-resize",
    "vmware-clipboard-host", "speaker-has-initialized",
];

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
     * @param {{ client_disks: (Array<string>|undefined), fps: (number|undefined) }=} host_options
     *   client_disks: slots whose image the first viewer provides; boot waits for it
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

        this.sessions = new Set();
        this.sticky = new Map();
        this.emulator = null;
        this.screen = new RemoteScreenAdapter(options.screen);
        this.audio = null;
        this.booted = null;

        if(!this.client_disks.size)
        {
            this.boot();
        }
    }

    boot()
    {
        if(this.booted) return this.booted;

        const options = Object.assign({}, this.options, {
            screen: Object.assign({}, this.options.screen, { adapter: this.screen }),
            disable_keyboard: true,
            disable_mouse: true,
            disable_speaker: true,
        });
        for(const [slot, backend] of this.client_disks)
        {
            options[slot] = new BlockBuffer(backend);
        }

        const emulator = this.emulator = new this.V86(options);

        for(const name of TO_VIEWER)
        {
            emulator.add_listener(name, value =>
            {
                if(STICKY.has(name)) this.sticky.set(name, value);
                if(name === "emulator-started") this.sticky.delete("emulator-stopped");
                if(name === "emulator-stopped") this.sticky.delete("emulator-started");
                this.broadcast(name, value);
            });
        }

        this.audio = new AudioPump(emulator.bus, (name, value) => this.broadcast(name, value));

        // emulation speed, so a viewer can tell a slow link from a starved machine
        this.mips = 0;
        let last = 0;
        this.mips_timer = setInterval(() =>
        {
            const cpu = emulator.v86 && emulator.v86.cpu;
            if(!cpu) return;
            const now = cpu.instruction_counter[0] >>> 0;
            this.mips = Math.round(((now - last) >>> 0) / 1e5) / 10;
            last = now;
        }, 1000);

        this.booted = new Promise(resolve =>
        {
            emulator.add_listener("emulator-loaded", () =>
            {
                this.screen.start(() =>
                {
                    const vga = emulator.v86 && emulator.v86.cpu.devices.vga;
                    vga && vga.screen_fill_buffer();
                }, this.fps);
                resolve(emulator);
            });
        });
        return this.booted;
    }

    broadcast(name, value)
    {
        for(const s of this.sessions) s.send(name, value);
    }

    /** Serve a new viewer on this session. */
    attach(session)
    {
        session.on("hello", hello => this.on_hello(session, hello || {}));
        session.onclose(() => this.sessions.delete(session));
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

        this.boot().then(emulator =>
        {
            this.sessions.add(session);
            this.screen.attach(session);

            for(const name of TO_MACHINE)
            {
                session.on(name, value => emulator.bus.send(name, value));
            }

            session.handle("run", () => emulator.run());
            session.handle("stop", () => emulator.stop());
            session.handle("restart", () => emulator.restart());
            session.handle("save_state", () => emulator.save_state());
            session.handle("restore_state", state => emulator.restore_state(state));
            session.handle("get_text_screen", () => this.screen.get_text_screen());
            session.handle("stats", () => this.stats());
            session.handle("is_running", () => emulator.is_running());

            session.send("welcome", {
                running: emulator.is_running(),
                disks: DISK_SLOTS.filter(s => this.options[s] || this.client_disks.has(s)),
            });
            for(const [name, value] of this.sticky) session.send(name, value);
        });
    }

    stats()
    {
        const s = this.screen.stats;
        const cpu = this.emulator && this.emulator.v86 && this.emulator.v86.cpu;
        return {
            frames: s.frames,
            tiles: s.tiles,
            raw_bytes: s.raw_bytes,
            sent_bytes: s.sent_bytes,
            encode_ms: s.encode_ms,
            instructions: cpu ? cpu.instruction_counter[0] >>> 0 : 0,
            mips: this.mips,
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

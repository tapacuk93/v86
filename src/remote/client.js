// Viewer side of a remote session: the browser's adapters (screen, keyboard,
// mouse, speaker, serial) wired to a machine running elsewhere.
//
// The adapters are the unmodified ones V86 uses locally. They sit on a local
// bus pair exactly as in V86; the other end of that pair, which would
// normally be the emulator, forwards to the link instead.

import { Bus } from "../bus.js";
import { ScreenAdapter } from "../browser/screen.js";
import { DummyScreenAdapter } from "../browser/dummy_screen.js";
import { KeyboardAdapter } from "../browser/keyboard.js";
import { MouseAdapter } from "../browser/mouse.js";
import { SpeakerAdapter } from "../browser/speaker.js";
import { SerialAdapter } from "../browser/serial.js";

import { connect } from "./link.js";
import { ScreenView } from "./screen_view.js";
import { attach_audio_sink } from "./audio.js";
import { BlobBackend, BlockBuffer, RemoteBackend, serve_blocks } from "./block.js";
import { MigrationSource, MigrationTarget, migration_sender } from "./migrate.js";
import { TO_VIEWER, TO_MACHINE } from "./bus_names.js";

const HAS_DOM = typeof window !== "undefined" && typeof document !== "undefined";

export class RemoteV86
{
    /**
     * @param {{
     *   url: string,
     *   screen_container: (HTMLElement|undefined),
     *   screen: (Object|undefined),
     *   serial_container: (HTMLTextAreaElement|undefined),
     *   disks: (Object|undefined),     slot -> File | FileSystemFileHandle | backend
     *   disable_speaker: (boolean|undefined),
     *   reconnect: (boolean|undefined),
     *   certificate_hash: (string|undefined),  base64 sha-256 of a self-signed server certificate
     *   asset_base: (string|undefined),        where build/ and bios/ are served (default "/"),
     *                                          for running the machine here after migrate_here()
     * }} options
     *
     * url: https://host:port/wt for WebTransport over HTTP/3, or ws(s)://... for
     * the websocket fallback
     */
    constructor(options)
    {
        this.options = options;
        const [adapter_bus, machine_bus] = Bus.create();
        this.bus = adapter_bus;
        this.machine_bus = machine_bus;
        this.session = null;
        this.backends = new Map();
        this.closed = false;
        this.running = false;

        // the machine runs here after migrate_here(), until migrate_to_server()
        this.local = null;
        this.incoming = null;

        const screen_options = Object.assign({}, options.screen);
        if(options.screen_container) screen_options.container = options.screen_container;

        if(HAS_DOM && screen_options.container)
        {
            // frames are pushed by the machine; there is nothing to pull
            this.screen_adapter = new ScreenAdapter(screen_options, () => {});
            this.keyboard_adapter = new KeyboardAdapter(adapter_bus);
            this.mouse_adapter = new MouseAdapter(adapter_bus, screen_options.container);
        }
        else
        {
            this.screen_adapter = new DummyScreenAdapter(screen_options);
        }
        if(HAS_DOM && !options.disable_speaker)
        {
            this.speaker_adapter = new SpeakerAdapter(adapter_bus);
        }
        if(HAS_DOM && options.serial_container)
        {
            this.serial_adapter = new SerialAdapter(options.serial_container, adapter_bus);
        }

        adapter_bus.register("emulator-started", () => { this.running = true; this.screen_adapter.continue(); });
        adapter_bus.register("emulator-stopped", () => { this.running = false; this.screen_adapter.pause(); });

        // input goes to wherever the machine is
        for(const name of TO_MACHINE)
        {
            machine_bus.register(name, value =>
            {
                if(this.local) this.local.bus.send(name, value);
                else if(this.session) this.session.send(name, value);
            });
        }
        // locally the speaker pulls, as in V86; remotely the machine pushes
        machine_bus.register("dac-request-data", () => this.local && this.local.bus.send("dac-request-data"));

        this.screen_switch = new ScreenSwitch(new DummyScreenAdapter());

        this.ready = this.open_disks().then(() => this.connect());
    }

    async open_disks()
    {
        for(const [slot, source] of Object.entries(this.options.disks || {}))
        {
            const backend = source.read && source.size !== undefined ? source : await BlobBackend.open(source);
            this.backends.set(slot, backend);
        }
    }

    async connect()
    {
        const hash = this.options.certificate_hash;
        const session = await connect(this.options.url, hash ? {
            serverCertificateHashes: [{ algorithm: "sha-256", value: Uint8Array.from(globalThis.atob(hash), c => c.charCodeAt(0)) }],
        } : undefined);
        this.session = session;

        const canvas = this.options.screen_container && this.options.screen_container.querySelector("canvas");
        this.view = new ScreenView(this.screen_adapter, session, canvas ? canvas.getContext("2d", { alpha: false }) : null);
        attach_audio_sink(session, this.machine_bus);
        for(const name of TO_VIEWER)
        {
            session.on(name, value => this.local || this.machine_bus.send(name, value));
        }
        serve_blocks(session, this.backends);
        this.serve_incoming_migration(session);

        const welcome = new Promise(resolve => session.on("welcome", resolve));
        session.send("hello", {
            video: this.view.supports_video(),
            disks: [...this.backends].map(([name, b]) => ({ name, size: b.size, readonly: !!b.readonly })),
        });

        session.onclose(() =>
        {
            if(this.session === session) this.session = null;
            if(!this.closed && this.options.reconnect !== false)
            {
                setTimeout(() => this.connect().catch(() => session.handle_close()), 1000);
            }
        });

        this.welcome = await welcome;
        this.running = !!this.welcome.running;
        return this.welcome;
    }

    // --- moving the machine here and back ---

    /** A local V86 identical to the host's, loaded and not running. */
    async create_local(config)
    {
        const { V86 } = await import("../browser/starter.js");
        const base = this.options.asset_base || "/";
        const options = {
            wasm_path: base + "build/" + config.wasm,
            bios: { url: base + "bios/seabios.bin" },
            vga_bios: { url: base + "bios/vgabios.bin" },
            memory_size: config.memory_size,
            vga_memory_size: config.vga_memory_size,
            acpi: config.acpi,
            autostart: false,
            // the screen this viewer already has takes over at the restore
            screen: { adapter: this.screen_switch.proxy },
            disable_keyboard: true,
            disable_mouse: true,
            disable_speaker: true,
        };
        for(const d of config.disks)
        {
            let backend;
            if(d.where === "viewer")
            {
                backend = this.backends.get(d.slot);
            }
            else
            {
                // stays on the host, read over the link
                backend = new RemoteBackend(d.slot, d.size, d.readonly);
                backend.set_session(this.session);
            }
            options[d.slot] = new BlockBuffer(backend);
        }

        const local = new V86(options);
        local.disk_buffers = config.disks.map(d => options[d.slot]);
        await new Promise(resolve => local.add_listener("emulator-loaded", resolve));

        for(const name of [...TO_VIEWER, "dac-send-data"])
        {
            local.add_listener(name, value => this.local === local && this.machine_bus.send(name, value));
        }
        return local;
    }

    serve_incoming_migration(session)
    {
        session.handle("mig.fragment", (region, pages, packed, sequence) =>
        {
            if(!this.incoming) throw new Error("no migration prepared");
            return this.incoming.target.apply_fragment(region, pages, packed, sequence);
        });
        session.handle("mig.final", async (packed, run) =>
        {
            const { target, local } = this.incoming;
            this.incoming = null;
            // hand the screen over before the restore draws on it
            this.screen_switch.set(this.screen_adapter);
            this.screen_adapter.screen_fill_buffer = () =>
            {
                const vga = local.v86.cpu.devices.vga;
                vga && vga.screen_fill_buffer();
            };
            await target.finish(packed, false);
            this.local = local;
            if(run !== false) await local.run();
            return true;
        });
    }

    /**
     * Take the machine over: it moves here by live migration and runs in this
     * browser; disks that stay on the host are read over the link.
     */
    async migrate_here()
    {
        if(this.local) throw new Error("the machine already runs here");
        const config = await this.session.call("machine_config");
        const local = await this.create_local(config);
        this.incoming = { target: new MigrationTarget(local), local };
        try
        {
            return await this.session.call("migrate_to_viewer");
        }
        catch(e)
        {
            this.incoming = null;
            local.destroy();
            throw e;
        }
    }

    /** Hand the machine back to the host, by live migration in the other direction. */
    async migrate_to_server()
    {
        const local = this.local;
        if(!local) throw new Error("the machine does not run here");
        await this.session.call("mig.prepare");
        const sender = migration_sender(this.session);
        const stats = await new MigrationSource(local, sender.send_fragment, sender.send_final).run();

        // the host runs it now: back to viewing
        this.local = null;
        this.screen_adapter.screen_fill_buffer = () => {};
        this.screen_switch.set(new DummyScreenAdapter());
        local.destroy();
        for(const b of local.disk_buffers) b.release();
        return stats;
    }

    // --- the parts of the V86 api that make sense for a viewer ---

    add_listener(name, fn) { this.bus.register(name, fn); }
    remove_listener(name, fn) { this.bus.unregister(name, fn); }

    run() { return this.local ? this.local.run() : this.session.call("run"); }
    stop() { return this.local ? this.local.stop() : this.session.call("stop"); }
    restart() { return this.local ? this.local.restart() : this.session.call("restart"); }
    save_state() { return this.local ? this.local.save_state() : this.session.call("save_state"); }
    restore_state(state) { return this.local ? this.local.restore_state(state) : this.session.call("restore_state", state); }
    is_running() { return this.local ? this.local.is_running() : this.running; }
    get location() { return this.local ? "here" : "host"; }
    stats() { return this.session.call("stats"); }
    get_text_screen() { return this.session.call("get_text_screen"); }

    async keyboard_send_scancodes(codes, delay)
    {
        for(const code of codes)
        {
            this.bus.send("keyboard-code", code);
            if(delay) await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    async keyboard_send_text(text, delay)
    {
        for(const chr of text)
        {
            this.keyboard_adapter.simulate_char(chr);
            if(delay) await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    serial0_send(text)
    {
        for(const chr of new TextEncoder().encode(text)) this.bus.send("serial0-input", chr);
    }

    screen_make_screenshot() { return this.screen_adapter.make_screenshot(); }
    screen_set_scale(sx, sy) { this.screen_adapter.set_scale(sx, sy); }

    destroy()
    {
        this.closed = true;
        this.local && this.local.destroy();
        this.session && this.session.close();
        this.screen_adapter.destroy();
        this.keyboard_adapter && this.keyboard_adapter.destroy();
        this.mouse_adapter && this.mouse_adapter.destroy();
        this.speaker_adapter && this.speaker_adapter.destroy && this.speaker_adapter.destroy();
    }
}

/**
 * A screen adapter that forwards to another one, which can be switched: the
 * local machine draws into a sink until it has been restored, then into the
 * viewer's own screen. Destroying it leaves the target alone.
 */
class ScreenSwitch
{
    constructor(initial)
    {
        this.current = initial;
        this.proxy = new Proxy({}, {
            get: (_, name) =>
            {
                if(name === "destroy") return () => {};
                const v = this.current[name];
                return typeof v === "function" ? v.bind(this.current) : v;
            },
        });
    }

    set(adapter)
    {
        this.current = adapter;
    }
}

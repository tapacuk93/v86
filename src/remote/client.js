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
import { BlobBackend, serve_blocks } from "./block.js";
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

        for(const name of TO_MACHINE)
        {
            machine_bus.register(name, value => this.session && this.session.send(name, value));
        }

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
            session.on(name, value => this.machine_bus.send(name, value));
        }
        serve_blocks(session, this.backends);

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

    // --- the parts of the V86 api that make sense for a viewer ---

    add_listener(name, fn) { this.bus.register(name, fn); }
    remove_listener(name, fn) { this.bus.unregister(name, fn); }

    run() { return this.session.call("run"); }
    stop() { return this.session.call("stop"); }
    restart() { return this.session.call("restart"); }
    save_state() { return this.session.call("save_state"); }
    restore_state(state) { return this.session.call("restore_state", state); }
    is_running() { return this.running; }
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
        this.session && this.session.close();
        this.screen_adapter.destroy();
        this.keyboard_adapter && this.keyboard_adapter.destroy();
        this.mouse_adapter && this.mouse_adapter.destroy();
        this.speaker_adapter && this.speaker_adapter.destroy && this.speaker_adapter.destroy();
    }
}

// A message session over a stream multiplexer (see mux.js).
//
// Messages go out on one of a few long lived streams chosen by their name,
// so unrelated traffic never queues behind each other:
//
//   ctl     hello/welcome, input, bus messages        (bidi, opened by the viewer)
//   screen  "s:" and "v:" messages, in order          (uni, from the machine)
//   audio   "a:" messages                             (uni, from the machine)
//
// and every rpc call runs on a fresh bidirectional stream of its own, so disk
// reads and state transfers proceed in parallel with each other and with the
// screen. Within a stream, messages queued during one turn of the event loop
// go out as one frame.

/* global queueMicrotask */

import { Writer, decode_frame } from "./codec.js";
import { WsMux, WebTransportMux } from "./mux.js";

const text_encoder = new TextEncoder();
const text_decoder = new TextDecoder();

function channel_of(name)
{
    const c = name.charCodeAt(0);
    if(name.charCodeAt(1) === 58 /* : */)
    {
        if(c === 115 /* s */ || c === 118 /* v */) return "screen";
        if(c === 97 /* a */) return "audio";
    }
    return "ctl";
}

class Channel
{
    constructor(session, label)
    {
        this.session = session;
        this.label = label;
        this.writer = new Writer(64 * 1024);
        this.queued = 0;
        this.stream = null;
        this.opening = null;
        this.flush_scheduled = false;
    }

    send(name, value)
    {
        this.writer.message(name, value);
        this.queued++;
        if(!this.flush_scheduled)
        {
            this.flush_scheduled = true;
            queueMicrotask(() => this.flush());
        }
    }

    flush()
    {
        this.flush_scheduled = false;
        if(!this.queued || this.session.closed) return;
        if(!this.stream)
        {
            if(!this.opening)
            {
                // the first frame on a stream names it
                this.opening = this.session.mux.open(this.label === "ctl" ? "bidi" : "uni").then(stream =>
                {
                    stream.write(text_encoder.encode(this.label));
                    this.attach(stream);
                    this.flush();
                }, () => this.session.handle_close());
            }
            return;
        }
        this.queued = 0;
        const frame = this.writer.take();
        this.session.bytes_sent += frame.length;
        this.stream.write(frame);
    }

    attach(stream)
    {
        this.stream = stream;
        this.session.listen(stream);
        if(this.label === "ctl")
        {
            stream.onend = () => this.session.handle_close();
        }
    }
}

export class Session
{
    /**
     * @param {Object} mux
     * @param {boolean} initiator  the viewer side, which opens the control stream
     */
    constructor(mux, initiator)
    {
        this.mux = mux;
        this.handlers = new Map();
        this.channels = new Map();
        this.closed = false;

        this.rpc_next_id = 1;
        this.rpc_methods = new Map();
        this.close_listeners = [];

        this.bytes_sent = 0;
        this.bytes_received = 0;

        mux.onstream = stream => this.accept(stream);
        mux.onclose = () => this.handle_close();

        if(initiator)
        {
            // open the control stream now: its arrival is how the other side learns of us
            this.channel("ctl").send("hello-stream", null);
        }
    }

    channel(label)
    {
        let c = this.channels.get(label);
        if(!c)
        {
            c = new Channel(this, label);
            this.channels.set(label, c);
        }
        return c;
    }

    accept(stream)
    {
        stream.next_frame().then(first =>
        {
            const label = text_decoder.decode(first);
            if(label === "rpc")
            {
                this.serve_rpc(stream);
                return;
            }
            if(label === "ctl")
            {
                this.channel("ctl").attach(stream);
                // the opener may have sent more right after the label
                return;
            }
            this.listen(stream);
        }, () => {});
    }

    listen(stream)
    {
        stream.onframe = frame =>
        {
            this.bytes_received += frame.length + 4;
            decode_frame(frame, (name, value) => this.dispatch(name, value));
        };
    }

    on(name, fn)
    {
        let list = this.handlers.get(name);
        if(!list)
        {
            this.handlers.set(name, list = []);
        }
        list.push(fn);
    }

    off(name, fn)
    {
        const list = this.handlers.get(name);
        if(list)
        {
            this.handlers.set(name, list.filter(f => f !== fn));
        }
    }

    onclose(fn)
    {
        if(this.closed)
        {
            fn();
            return;
        }
        this.close_listeners.push(fn);
    }

    dispatch(name, value)
    {
        const list = this.handlers.get(name);
        if(!list) return;
        for(let i = 0; i < list.length; i++)
        {
            list[i](value);
        }
    }

    /** Queue a message on its channel; it goes out at the end of the current turn. */
    send(name, value)
    {
        if(this.closed) return;
        this.channel(channel_of(name)).send(name, value);
    }

    /** Call a method on the other side, on a stream of its own. */
    async call(method, ...args)
    {
        if(this.closed) throw new Error("link closed");
        const stream = await this.mux.open("bidi");
        stream.write(text_encoder.encode("rpc"));
        const w = new Writer(256);
        w.message("rpc", [method, args]);
        const request = w.take();
        this.bytes_sent += request.length;
        stream.write(request);
        const response = await stream.next_frame();
        this.bytes_received += response.length;
        stream.end();
        let result;
        decode_frame(response, (name, value) => { result = value; });
        const [ok, value] = result;
        if(!ok) throw new Error(value);
        return value;
    }

    handle(method, fn)
    {
        this.rpc_methods.set(method, fn);
    }

    async serve_rpc(stream)
    {
        let request;
        try
        {
            request = await stream.next_frame();
        }
        catch(e)
        {
            return;
        }
        let call;
        decode_frame(request, (name, value) => { call = value; });
        const [method, args] = call;
        const w = new Writer(256);
        try
        {
            const fn = this.rpc_methods.get(method);
            if(!fn) throw new Error("no such method: " + method);
            w.message("rpc-result", [true, await fn(...args)]);
        }
        catch(e)
        {
            w.message("rpc-result", [false, String(e && e.message || e)]);
        }
        const response = w.take();
        this.bytes_sent += response.length;
        stream.write(response);
        stream.end();
    }

    handle_close()
    {
        if(this.closed) return;
        this.closed = true;
        const listeners = this.close_listeners;
        this.close_listeners = [];
        for(const fn of listeners) fn();
    }

    close()
    {
        for(const c of this.channels.values()) c.flush();
        this.mux.close();
        this.handle_close();
    }
}

/**
 * Wrap a WebSocket (browser, or node >= 22 client) as a message transport.
 * @param {WebSocket} ws
 */
export function websocket_transport(ws)
{
    ws.binaryType = "arraybuffer";
    const transport = {
        send: bytes => ws.send(bytes),
        close: () => ws.close(),
        onmessage: null,
        onclose: null,
    };
    ws.addEventListener("message", e =>
    {
        if(typeof e.data !== "string")
        {
            transport.onmessage(new Uint8Array(e.data));
        }
    });
    ws.addEventListener("close", () => transport.onclose && transport.onclose());
    ws.addEventListener("error", () => transport.onclose && transport.onclose());
    return transport;
}

function connect_websocket(url)
{
    return new Promise((resolve, reject) =>
    {
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        ws.addEventListener("open", () => resolve(new Session(new WsMux(websocket_transport(ws), true), true)), { once: true });
        ws.addEventListener("error", () => reject(new Error("websocket to " + url + " failed")), { once: true });
    });
}

/**
 * Connect a viewer session. https:// urls use WebTransport (HTTP/3);
 * ws:// and wss:// urls use the websocket fallback.
 * @param {string} url
 * @param {Object=} options  for WebTransport: { serverCertificateHashes }
 */
export async function connect(url, options)
{
    if(url.startsWith("https://"))
    {
        return new Session(await WebTransportMux.connect(url, options), true);
    }
    return connect_websocket(url);
}

/** Machine side of a websocket fallback connection. */
export function accept_websocket(transport)
{
    return new Session(new WsMux(transport, false), false);
}

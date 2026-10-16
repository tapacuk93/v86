/* global queueMicrotask */
// A message session over any ordered, reliable byte transport (websocket,
// MessagePort, a socket pair in tests).
//
// Messages queued during one turn of the event loop go out as one frame:
// the emulator emits bursts of small messages (serial bytes, screen ops,
// input echoes) and one websocket frame per message would dominate the cost.

import { Writer, decode_frame } from "./codec.js";

/**
 * transport:
 *   send(Uint8Array)
 *   close()
 *   buffered_amount() -> number    bytes not yet handed to the network
 *   onmessage = function(Uint8Array)
 *   onclose = function()
 */
export class Session
{
    constructor(transport)
    {
        this.transport = transport;
        this.handlers = new Map();
        this.writer = new Writer(64 * 1024);
        this.queued = 0;
        this.flush_scheduled = false;
        this.closed = false;

        this.rpc_next_id = 1;
        this.rpc_pending = new Map();
        this.rpc_methods = new Map();

        this.close_listeners = [];

        this.bytes_sent = 0;
        this.bytes_received = 0;

        transport.onmessage = bytes =>
        {
            this.bytes_received += bytes.length;
            decode_frame(bytes, (name, value) => this.dispatch(name, value));
        };
        transport.onclose = () => this.handle_close();

        this.on("rpc", ([id, method, args]) => this.handle_rpc(id, method, args));
        this.on("rpc-result", ([id, ok, value]) =>
        {
            const pending = this.rpc_pending.get(id);
            if(!pending) return;
            this.rpc_pending.delete(id);
            ok ? pending.resolve(value) : pending.reject(new Error(value));
        });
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

    /** Queue a message; it goes out at the end of the current turn. */
    send(name, value)
    {
        if(this.closed) return;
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
        if(!this.queued || this.closed) return;
        this.queued = 0;
        const frame = this.writer.take();
        this.bytes_sent += frame.length;
        this.transport.send(frame);
    }

    buffered_amount()
    {
        return this.transport.buffered_amount();
    }

    call(method, ...args)
    {
        const id = this.rpc_next_id++;
        return new Promise((resolve, reject) =>
        {
            this.rpc_pending.set(id, { resolve, reject });
            this.send("rpc", [id, method, args]);
        });
    }

    handle(method, fn)
    {
        this.rpc_methods.set(method, fn);
    }

    async handle_rpc(id, method, args)
    {
        const fn = this.rpc_methods.get(method);
        try
        {
            if(!fn) throw new Error("no such method: " + method);
            this.send("rpc-result", [id, true, await fn(...args)]);
        }
        catch(e)
        {
            this.send("rpc-result", [id, false, String(e && e.message || e)]);
        }
    }

    handle_close()
    {
        if(this.closed) return;
        this.closed = true;
        for(const { reject } of this.rpc_pending.values())
        {
            reject(new Error("link closed"));
        }
        this.rpc_pending.clear();
        for(const fn of this.close_listeners) fn();
    }

    close()
    {
        this.flush();
        this.transport.close();
        this.handle_close();
    }
}

/**
 * Wrap a browser (or node >= 22 client) WebSocket.
 * @param {WebSocket} ws
 */
export function websocket_transport(ws)
{
    ws.binaryType = "arraybuffer";
    const transport = {
        send: bytes => ws.send(bytes),
        close: () => ws.close(),
        buffered_amount: () => ws.bufferedAmount,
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

/**
 * Wrap a MessagePort or Worker (an emulator running in a worker of the same page).
 */
export function message_port_transport(port)
{
    const transport = {
        send: bytes => port.postMessage(bytes, [bytes.buffer]),
        close: () => port.close ? port.close() : port.terminate(),
        buffered_amount: () => 0,
        onmessage: null,
        onclose: null,
    };
    port.onmessage = e => transport.onmessage(e.data);
    return transport;
}

/**
 * Open a websocket and resolve with a session once it is connected.
 * @param {string} url
 */
export function connect(url)
{
    return new Promise((resolve, reject) =>
    {
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        ws.addEventListener("open", () => resolve(new Session(websocket_transport(ws))), { once: true });
        ws.addEventListener("error", e => reject(new Error("websocket to " + url + " failed")), { once: true });
    });
}

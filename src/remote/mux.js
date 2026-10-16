// Stream multiplexers for Session.
//
// A mux opens and accepts independent ordered streams; Session puts the
// screen, the audio, the control messages and every rpc (each disk read, a
// state transfer) on streams of their own, so that over HTTP/3 a loss on one
// never stalls another, and large transfers proceed in parallel.
//
// mux:
//   open("uni"|"bidi") -> Promise<FrameStream>
//   onstream = function(FrameStream)     a stream the other side opened
//   onclose = function()
//   close()
//
// FrameStream carries length-prefixed frames over a byte stream:
//   write(Uint8Array)       one frame
//   end()                   no more frames from this side
//   onframe = function(Uint8Array)
//   onend = function()      the other side ended or the stream broke
//
// Three muxes: WebTransport (browsers), the h3-edge bridge (node, see
// edge_bridge.js), and WsMux, which emulates streams over one websocket for
// clients without WebTransport.

/* global WebTransport */

/** Parses length-prefixed frames out of arbitrary chunks. */
class FrameParser
{
    constructor(onframe)
    {
        this.onframe = onframe;
        this.buffer = new Uint8Array(0);
    }

    push(chunk)
    {
        let buf = chunk;
        if(this.buffer.length)
        {
            buf = new Uint8Array(this.buffer.length + chunk.length);
            buf.set(this.buffer);
            buf.set(chunk, this.buffer.length);
        }
        let pos = 0;
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        while(buf.length - pos >= 4)
        {
            const len = view.getUint32(pos, true);
            if(buf.length - pos - 4 < len) break;
            this.onframe(buf.subarray(pos + 4, pos + 4 + len));
            pos += 4 + len;
        }
        this.buffer = pos === buf.length ? new Uint8Array(0) : buf.slice(pos);
    }
}

function length_prefixed(frame)
{
    const out = new Uint8Array(4 + frame.length);
    new DataView(out.buffer).setUint32(0, frame.length, true);
    out.set(frame, 4);
    return out;
}

export class FrameStream
{
    constructor()
    {
        this.handler = null;
        this.onend = null;
        this.ended = false;
        // frames that arrive before anyone listens are kept, not dropped
        this.backlog = [];
        this.parser = new FrameParser(frame => this.deliver(frame));
    }

    get onframe() { return this.handler; }

    set onframe(fn)
    {
        this.handler = fn;
        while(this.handler && this.backlog.length)
        {
            this.handler(this.backlog.shift());
        }
    }

    deliver(frame)
    {
        if(this.handler && !this.backlog.length)
        {
            this.handler(frame);
        }
        else
        {
            this.backlog.push(frame);
        }
    }

    // subclasses: write_bytes(Uint8Array), end_write()

    write(frame)
    {
        this.write_bytes(length_prefixed(frame));
    }

    end()
    {
        this.end_write();
    }

    /** Wait for exactly one frame (rpc streams). */
    next_frame()
    {
        return new Promise((resolve, reject) =>
        {
            this.onframe = frame => { this.handler = null; resolve(frame); };
            const prev_end = this.onend;
            this.onend = () => { prev_end && prev_end(); reject(new Error("stream ended")); };
        });
    }

    received(chunk)
    {
        this.parser.push(chunk);
    }

    finished()
    {
        if(this.ended) return;
        this.ended = true;
        this.onend && this.onend();
    }
}

// --- node sockets (edge bridge) ---

export class SocketFrameStream extends FrameStream
{
    /**
     * @param {Object} socket  node net.Socket
     * @param {Uint8Array=} initial  bytes already read past the header line
     */
    constructor(socket, initial)
    {
        super();
        this.socket = socket;
        socket.setNoDelay && socket.setNoDelay(true);
        socket.on("data", data => this.received(new Uint8Array(data.buffer, data.byteOffset, data.length)));
        socket.on("end", () => { this.finished(); socket.end(); });
        socket.on("close", () => this.finished());
        socket.on("error", () => this.finished());
        if(initial && initial.length)
        {
            this.received(initial);
        }
    }

    write_bytes(bytes)
    {
        if(!this.socket.destroyed) this.socket.write(bytes);
    }

    end_write()
    {
        if(!this.socket.destroyed) this.socket.end();
    }
}

// --- browser WebTransport ---

class WebFrameStream extends FrameStream
{
    constructor(readable, writable)
    {
        super();
        this.writer = writable ? writable.getWriter() : null;
        if(readable) this.pump(readable.getReader());
    }

    async pump(reader)
    {
        try
        {
            for(;;)
            {
                const { value, done } = await reader.read();
                if(done) break;
                this.received(value);
            }
        }
        catch(e)
        {
            // reset by the other side
        }
        this.finished();
    }

    write_bytes(bytes)
    {
        this.writer && this.writer.write(bytes).catch(() => this.finished());
    }

    end_write()
    {
        this.writer && this.writer.close().catch(() => {});
    }
}

export class WebTransportMux
{
    /**
     * @param {string} url  https://host:port/wt
     * @param {Object=} options  WebTransport options (serverCertificateHashes)
     */
    static async connect(url, options)
    {
        const wt = new WebTransport(url, Object.assign({ congestionControl: "low-latency" }, options));
        await wt.ready;
        return new WebTransportMux(wt);
    }

    constructor(wt)
    {
        this.wt = wt;
        this.onstream = null;
        this.onclose = null;
        this.accept(wt.incomingBidirectionalStreams, s => new WebFrameStream(s.readable, s.writable));
        this.accept(wt.incomingUnidirectionalStreams, s => new WebFrameStream(s, null));
        wt.closed.then(() => this.onclose && this.onclose(), () => this.onclose && this.onclose());
    }

    async accept(streams, wrap)
    {
        const reader = streams.getReader();
        try
        {
            for(;;)
            {
                const { value, done } = await reader.read();
                if(done) return;
                this.onstream && this.onstream(wrap(value));
            }
        }
        catch(e)
        {
            // session closed
        }
    }

    async open(kind)
    {
        if(kind === "uni")
        {
            return new WebFrameStream(null, await this.wt.createUnidirectionalStream());
        }
        const s = await this.wt.createBidirectionalStream();
        return new WebFrameStream(s.readable, s.writable);
    }

    close()
    {
        try { this.wt.close(); } catch(e) {}
    }
}

// --- streams emulated over one websocket ---

const WS_OPEN = 1;
const WS_DATA = 2;
const WS_END = 3;

class WsFrameStream extends FrameStream
{
    constructor(mux, id)
    {
        super();
        this.mux = mux;
        this.id = id;
    }

    write(frame)
    {
        // a websocket message already delimits the frame
        this.mux.send(WS_DATA, this.id, frame);
    }

    end_write()
    {
        this.mux.send(WS_END, this.id);
    }
}

export class WsMux
{
    /**
     * @param {Object} transport  message transport: send(Uint8Array), onmessage, onclose, close()
     * @param {boolean} initiator  the side that connected; picks odd stream ids
     */
    constructor(transport, initiator)
    {
        this.transport = transport;
        this.next_id = initiator ? 1 : 2;
        this.streams = new Map();
        this.onstream = null;
        this.onclose = null;

        transport.onmessage = bytes =>
        {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const type = bytes[0];
            const id = view.getUint32(1, true);
            let stream = this.streams.get(id);
            if(type === WS_OPEN)
            {
                stream = new WsFrameStream(this, id);
                this.streams.set(id, stream);
                this.onstream && this.onstream(stream);
                return;
            }
            if(!stream) return;
            if(type === WS_DATA)
            {
                stream.deliver(bytes.slice(5));
            }
            else if(type === WS_END)
            {
                this.streams.delete(id);
                stream.finished();
            }
        };
        transport.onclose = () =>
        {
            for(const s of this.streams.values()) s.finished();
            this.streams.clear();
            this.onclose && this.onclose();
        };
    }

    send(type, id, payload)
    {
        const out = new Uint8Array(5 + (payload ? payload.length : 0));
        out[0] = type;
        new DataView(out.buffer).setUint32(1, id, true);
        if(payload) out.set(payload, 5);
        this.transport.send(out);
    }

    async open(kind)
    {
        const id = this.next_id;
        this.next_id += 2;
        const stream = new WsFrameStream(this, id);
        this.streams.set(id, stream);
        this.send(WS_OPEN, id);
        return stream;
    }

    close()
    {
        this.transport.close();
    }
}

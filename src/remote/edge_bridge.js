// Node side of tools/h3-edge: each WebTransport session arrives as a control
// connection on a unix socket, and each of its streams as a connection of its
// own. This turns them back into a mux (see mux.js) per session.

import net from "node:net";
import fs from "node:fs";
import { SocketFrameStream } from "./mux.js";

class EdgeMux
{
    constructor(control)
    {
        this.control = control;
        this.onstream = null;
        this.onclose = null;
        this.next_tag = 1;
        this.pending = new Map();   // tag -> resolve
        this.streams = new Set();
        this.closed = false;
        const end = () => this.handle_close();
        control.on("close", end);
        control.on("error", end);
        control.on("end", end);
    }

    open(kind)
    {
        if(this.closed) return Promise.reject(new Error("session closed"));
        const tag = this.next_tag++;
        return new Promise((resolve, reject) =>
        {
            this.pending.set(tag, { resolve, reject });
            this.control.write(JSON.stringify({ open: kind, tag }) + "\n");
        });
    }

    opened(tag, socket, rest)
    {
        const p = this.pending.get(tag);
        if(!p)
        {
            socket.destroy();
            return;
        }
        this.pending.delete(tag);
        p.resolve(this.track(new SocketFrameStream(socket, rest)));
    }

    incoming(socket, rest)
    {
        const stream = this.track(new SocketFrameStream(socket, rest));
        this.onstream && this.onstream(stream);
    }

    track(stream)
    {
        this.streams.add(stream);
        stream.socket.on("close", () => this.streams.delete(stream));
        return stream;
    }

    handle_close()
    {
        if(this.closed) return;
        this.closed = true;
        for(const { reject } of this.pending.values()) reject(new Error("session closed"));
        this.pending.clear();
        for(const s of this.streams) s.socket.destroy();
        this.onclose && this.onclose();
    }

    close()
    {
        this.control.end();
        this.handle_close();
    }
}

/**
 * Listen for the edge on a unix socket.
 * @param {string} path
 * @param {function(EdgeMux, Object)} on_session
 */
export function listen_edge(path, on_session)
{
    try { fs.unlinkSync(path); } catch(e) {}
    const sessions = new Map();

    const server = net.createServer(socket =>
    {
        let head = Buffer.alloc(0);
        const on_data = data =>
        {
            head = Buffer.concat([head, data]);
            const nl = head.indexOf(10);
            if(nl < 0) return;
            socket.off("data", on_data);
            socket.pause();
            const header = JSON.parse(head.subarray(0, nl).toString());
            const rest = new Uint8Array(head.subarray(nl + 1));

            if(header.t === "session")
            {
                const mux = new EdgeMux(socket);
                sessions.set(header.sid, mux);
                socket.on("close", () => sessions.delete(header.sid));
                socket.resume();
                on_session(mux, header);
                return;
            }

            const mux = sessions.get(header.sid);
            if(!mux)
            {
                socket.destroy();
                return;
            }
            if(header.t === "opened")
            {
                mux.opened(header.tag, socket, rest);
            }
            else
            {
                mux.incoming(socket, rest);
            }
            socket.resume();
        };
        socket.on("data", on_data);
        socket.on("error", () => {});
    });
    server.listen(path);
    return server;
}

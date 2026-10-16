// Minimal RFC 6455 websocket server for node, binary frames only, so the
// remote host has no dependencies. No extensions: payloads that benefit from
// compression (screen tiles) are already compressed.

import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xA;

/**
 * Attach to an http.Server; calls on_connection(transport, request) for each
 * websocket whose path passes `accept_path`.
 */
export function attach_websocket_server(http_server, on_connection, accept_path = () => true)
{
    http_server.on("upgrade", (req, socket, head) =>
    {
        const key = req.headers["sec-websocket-key"];
        if(!key || (req.headers.upgrade || "").toLowerCase() !== "websocket" || !accept_path(req.url))
        {
            socket.destroy();
            return;
        }
        const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
        socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
        // latency matters more than packet count: frames are already batched
        socket.setNoDelay(true);
        on_connection(socket_transport(socket, head), req);
    });
}

function frame_header(opcode, length)
{
    let header;
    if(length < 126)
    {
        header = Buffer.allocUnsafe(2);
        header[1] = length;
    }
    else if(length < 0x10000)
    {
        header = Buffer.allocUnsafe(4);
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    }
    else
    {
        header = Buffer.allocUnsafe(10);
        header[1] = 127;
        header.writeUInt32BE(Math.floor(length / 0x100000000), 2);
        header.writeUInt32BE(length >>> 0, 6);
    }
    header[0] = 0x80 | opcode;
    return header;
}

function socket_transport(socket, head)
{
    let chunks = head && head.length ? [head] : [];
    let chunks_length = head ? head.length : 0;
    let fragments = [];
    let message_opcode = OP_BINARY;
    let closed = false;

    const transport = {
        send(bytes)
        {
            if(closed) return;
            socket.cork();
            socket.write(frame_header(OP_BINARY, bytes.length));
            socket.write(bytes);
            socket.uncork();
        },
        close()
        {
            if(closed) return;
            closed = true;
            socket.end(frame_header(OP_CLOSE, 0));
        },
        buffered_amount: () => socket.writableLength,
        onmessage: null,
        onclose: null,
    };

    function take(n)
    {
        // concatenate lazily, most frames arrive in one chunk
        if(chunks.length > 1)
        {
            chunks = [Buffer.concat(chunks, chunks_length)];
        }
        const buf = chunks[0];
        const out = buf.subarray(0, n);
        const rest = buf.subarray(n);
        chunks = rest.length ? [rest] : [];
        chunks_length -= n;
        return out;
    }

    function peek(n)
    {
        if(chunks.length > 1)
        {
            chunks = [Buffer.concat(chunks, chunks_length)];
        }
        return chunks[0].subarray(0, n);
    }

    function parse()
    {
        for(;;)
        {
            if(chunks_length < 2) return;
            const h = peek(Math.min(chunks_length, 14));
            const fin = h[0] & 0x80;
            const opcode = h[0] & 0x0F;
            const masked = h[1] & 0x80;
            let length = h[1] & 0x7F;
            let offset = 2;
            if(length === 126)
            {
                if(chunks_length < 4) return;
                length = h.readUInt16BE(2);
                offset = 4;
            }
            else if(length === 127)
            {
                if(chunks_length < 10) return;
                length = h.readUInt32BE(2) * 0x100000000 + h.readUInt32BE(6);
                offset = 10;
            }
            const mask_offset = offset;
            if(masked) offset += 4;
            if(chunks_length < offset + length) return;

            const frame = take(offset + length);
            const payload = Buffer.from(frame.subarray(offset));
            if(masked)
            {
                const mask = frame.subarray(mask_offset, mask_offset + 4);
                for(let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            }

            switch(opcode)
            {
                case OP_PING:
                    socket.write(Buffer.concat([frame_header(OP_PONG, payload.length), payload]));
                    break;
                case OP_PONG:
                    break;
                case OP_CLOSE:
                    if(!closed)
                    {
                        closed = true;
                        socket.end(frame_header(OP_CLOSE, 0));
                    }
                    return;
                case OP_TEXT:
                case OP_BINARY:
                case OP_CONT:
                    if(opcode !== OP_CONT) message_opcode = opcode;
                    fragments.push(payload);
                    if(fin)
                    {
                        const message = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
                        fragments = [];
                        if(message_opcode === OP_BINARY)
                        {
                            transport.onmessage(new Uint8Array(message.buffer, message.byteOffset, message.length));
                        }
                    }
                    break;
            }
        }
    }

    socket.on("data", data =>
    {
        chunks.push(data);
        chunks_length += data.length;
        parse();
    });
    const on_close = () =>
    {
        closed = true;
        transport.onclose && transport.onclose();
    };
    socket.on("close", on_close);
    socket.on("error", on_close);

    return transport;
}

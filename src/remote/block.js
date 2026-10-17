// Disk images that can live on either side of the link.
//
// A backend is the storage: { size, readonly, read(offset, len) -> Promise<Uint8Array>,
// write(offset, bytes) -> Promise }. BlockBuffer adapts one to the buffer
// interface ide.js and floppy.js use (get/set/get_from_cache/get_state/...),
// with a chunk cache and sequential readahead, so a backend across the network
// costs one round trip per megabyte of streaming read rather than per sector.
//
// Backends:
//   FileBackend    a host file, through node's fs. Works in node and in a
//                  browser shell that exposes fs (electron, nw.js)
//   BlobBackend    a File/Blob or a FileSystemFileHandle, read only
//   HttpBackend    an image served over http with range requests (h3-edge
//                  serves them over HTTP/3, where parallel requests share one
//                  connection without blocking each other), read only
//   RemoteBackend  a backend on the other end of a Session, served by BlockServer

const BLOCK = 256;                  // unit of the write overlay, as in buffer.js
const CHUNK = 64 * 1024;            // unit of reading and caching
const MAX_READAHEAD = 32;           // chunks
const PARALLEL_UNIT = 4;            // chunks per request when several are in flight
const CACHE_LIMIT = 64 * 1024 * 1024;

// every live BlockBuffer, so that migration can wait for all disk activity to settle
const live_buffers = new Set();

export class BlockBuffer
{
    /**
     * Resolves once no BlockBuffer has a read or write in flight, including
     * any that the completions start. A machine being stopped for migration
     * must reach this before its memory and device state are taken: a read
     * completing later would write guest memory and device state behind the
     * snapshot's back.
     */
    static async settle()
    {
        for(;;)
        {
            const pending = [];
            for(const b of live_buffers) pending.push(...b.inflight);
            if(!pending.length) return;
            await Promise.allSettled(pending);
            // let completion callbacks run, they may issue more
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    /**
     * @param {Object} backend
     * @param {{ overlay: (boolean|undefined) }=} options
     *   overlay: keep writes in memory (and in saved states) instead of
     *   writing them to the backend. Forced for read only backends.
     */
    constructor(backend, options = {})
    {
        this.backend = backend;
        this.byteLength = backend.size;
        this.overlay_mode = !!options.overlay || backend.readonly;

        this.cache = new Map();         // chunk index -> Uint8Array, in lru order
        this.cache_bytes = 0;
        this.loading = new Map();       // chunk index -> Promise<Uint8Array>

        this.overlay = new Map();       // block index -> Uint8Array
        this.pending = new Map();       // block index -> data whose write has not completed

        this.next_sequential = -1;
        this.readahead = 1;

        this.inflight = new Set();
        live_buffers.add(this);

        this.onload = undefined;
        this.onprogress = undefined;
    }

    load()
    {
        this.onload && this.onload(Object.create(null));
    }

    load_chunks(first, count)
    {
        const existing = this.loading.get(first);
        if(existing && count === 1) return existing;

        // the run of chunks not yet cached or loading
        let n = 0;
        const last_chunk = Math.ceil(this.byteLength / CHUNK);
        while(n < count && first + n < last_chunk && !this.cache.has(first + n) && !this.loading.has(first + n)) n++;
        if(!n) return this.loading.get(first) || Promise.resolve();

        // split into requests of PARALLEL_UNIT chunks, all in flight at once:
        // over HTTP/3 each is a stream of its own
        const requests = [];
        for(let i = 0; i < n; i += PARALLEL_UNIT)
        {
            requests.push(this.load_run(first + i, Math.min(PARALLEL_UNIT, n - i)));
        }
        return Promise.all(requests);
    }

    load_run(first, n)
    {
        const offset = first * CHUNK;
        const len = Math.min(n * CHUNK, this.byteLength - offset);
        const read = this.backend.read(offset, len).then(bytes =>
        {
            for(let i = 0; i < n; i++)
            {
                const c = bytes.slice(i * CHUNK, Math.min((i + 1) * CHUNK, len));
                this.loading.delete(first + i);
                this.insert(first + i, c);
            }
            return bytes;
        }, err =>
        {
            for(let i = 0; i < n; i++) this.loading.delete(first + i);
            throw err;
        });
        for(let i = 0; i < n; i++)
        {
            this.loading.set(first + i, read.then(() => this.cache.get(first + i)));
        }
        return read;
    }

    insert(index, data)
    {
        this.cache.set(index, data);
        this.cache_bytes += data.length;
        while(this.cache_bytes > CACHE_LIMIT)
        {
            const [oldest, old] = this.cache.entries().next().value;
            this.cache.delete(oldest);
            this.cache_bytes -= old.length;
        }
    }

    /** Apply writes not yet in the backend (or never going there) on top of read data. */
    apply_overlay(offset, out)
    {
        if(!this.overlay.size && !this.pending.size) return;
        const first = offset / BLOCK | 0;
        const count = Math.ceil(out.length / BLOCK);
        for(let i = 0; i < count; i++)
        {
            const block = this.pending.get(first + i) || this.overlay.get(first + i);
            if(block) out.set(block.subarray(0, Math.min(BLOCK, out.length - i * BLOCK)), i * BLOCK);
        }
    }

    get_from_cache(offset, len)
    {
        const out = new Uint8Array(len);
        for(let pos = 0; pos < len;)
        {
            const abs = offset + pos;
            const c = this.cache.get(abs / CHUNK | 0);
            if(!c) return undefined;
            const within = abs % CHUNK;
            const n = Math.min(len - pos, c.length - within);
            out.set(c.subarray(within, within + n), pos);
            pos += n;
        }
        this.apply_overlay(offset, out);
        return out;
    }

    track(promise)
    {
        const p = promise.finally(() => this.inflight.delete(p));
        this.inflight.add(p);
        return p;
    }

    /** Stop counting this buffer (its machine is gone). */
    release()
    {
        live_buffers.delete(this);
    }

    get(offset, len, fn)
    {
        const cached = this.get_from_cache(offset, len);

        // sequential detection drives readahead, doubling up to MAX_READAHEAD chunks
        const first = offset / CHUNK | 0;
        const last = (offset + len - 1) / CHUNK | 0;
        if(first === this.next_sequential || first === this.next_sequential - 1)
        {
            this.readahead = Math.min(this.readahead * 2, MAX_READAHEAD);
        }
        else
        {
            this.readahead = 1;
        }
        this.next_sequential = last + 1;
        if(this.readahead > 1)
        {
            this.load_chunks(last + 1, this.readahead).catch(() => {});
        }

        if(cached)
        {
            fn(cached);
            return;
        }

        const waits = [];
        for(let i = first; i <= last; i++)
        {
            if(!this.cache.has(i)) waits.push(this.load_chunks(i, last - i + 1));
        }
        // tracked until fn has run, since fn is what writes guest memory
        this.track(Promise.all(waits).then(() =>
        {
            const out = this.get_from_cache(offset, len);
            if(out)
            {
                fn(out);
                return;
            }
            // evicted between load and use (tiny cache limit); read directly
            return this.backend.read(offset, len).then(bytes =>
            {
                const copy = bytes.slice();
                this.apply_overlay(offset, copy);
                fn(copy);
            });
        }));
    }

    get_and_cache(offset, len, fn)
    {
        this.get(offset, len, fn);
    }

    set(start, data, fn)
    {
        // keep cached chunks coherent
        for(let pos = 0; pos < data.length;)
        {
            const abs = start + pos;
            const index = abs / CHUNK | 0;
            const within = abs % CHUNK;
            const c = this.cache.get(index);
            const n = Math.min(data.length - pos, CHUNK - within);
            if(c) c.set(data.subarray(pos, pos + n), within);
            pos += n;
        }

        const first = start / BLOCK | 0;
        const count = Math.ceil(data.length / BLOCK);

        if(this.overlay_mode)
        {
            for(let i = 0; i < count; i++)
            {
                this.overlay.set(first + i, data.slice(i * BLOCK, (i + 1) * BLOCK));
            }
            fn();
            return;
        }

        // write through, but complete immediately: reads see the data via
        // `pending` until the backend has it, so ordering is preserved
        const copy = data.slice();
        const blocks = [];
        for(let i = 0; i < count; i++)
        {
            const b = copy.subarray(i * BLOCK, (i + 1) * BLOCK);
            this.pending.set(first + i, b);
            blocks.push(b);
        }
        this.track(this.backend.write(start, copy).then(() =>
        {
            for(let i = 0; i < count; i++)
            {
                if(this.pending.get(first + i) === blocks[i]) this.pending.delete(first + i);
            }
        }));
        fn();
    }

    get_buffer(fn)
    {
        fn();
    }

    get_state()
    {
        // written-through data lives in the backend; only an overlay is machine state
        const blocks = [];
        for(const [index, block] of this.overlay) blocks.push([index, block]);
        return [blocks];
    }

    set_state(state)
    {
        this.overlay.clear();
        for(const [index, block] of state[0] || [])
        {
            this.overlay.set(index, block);
        }
    }
}

/**
 * A file on the host, through node's fs. Also usable from a browser shell
 * that exposes fs (electron with node integration, nw.js): pass its fs module.
 */
export class FileBackend
{
    static async open(path, { readonly = false, fs = null } = {})
    {
        if(!fs)
        {
            fs = globalThis.require ? globalThis.require("fs") : await import("node:fs");
        }
        const fd = fs.openSync(path, readonly ? "r" : "r+");
        return new FileBackend(fs, fd, fs.fstatSync(fd).size, readonly);
    }

    constructor(fs, fd, size, readonly)
    {
        this.fs = fs;
        this.fd = fd;
        this.size = size;
        this.readonly = readonly;
    }

    read(offset, len)
    {
        return new Promise((resolve, reject) =>
        {
            const out = new Uint8Array(len);
            this.fs.read(this.fd, out, 0, len, offset, (err, n) => err ? reject(err) : resolve(out));
        });
    }

    write(offset, bytes)
    {
        return new Promise((resolve, reject) =>
        {
            this.fs.write(this.fd, bytes, 0, bytes.length, offset, err => err ? reject(err) : resolve());
        });
    }
}

/** A File or Blob, or a FileSystemFileHandle (File System Access API). Read only. */
export class BlobBackend
{
    static async open(source)
    {
        const blob = source.getFile ? await source.getFile() : source;
        return new BlobBackend(blob);
    }

    constructor(blob)
    {
        this.blob = blob;
        this.size = blob.size;
        this.readonly = true;
    }

    async read(offset, len)
    {
        return new Uint8Array(await this.blob.slice(offset, offset + len).arrayBuffer());
    }

    write()
    {
        return Promise.reject(new Error("read only"));
    }
}

export class HttpBackend
{
    static async open(url)
    {
        const response = await fetch(url, { method: "HEAD" });
        if(!response.ok) throw new Error(url + ": " + response.status);
        return new HttpBackend(url, +response.headers.get("content-length"));
    }

    constructor(url, size)
    {
        this.url = url;
        this.size = size;
        this.readonly = true;
    }

    async read(offset, len)
    {
        const response = await fetch(this.url, { headers: { range: `bytes=${offset}-${offset + len - 1}` } });
        if(response.status !== 206 && !(response.status === 200 && offset === 0 && len === this.size))
        {
            throw new Error(this.url + ": range request answered " + response.status);
        }
        return new Uint8Array(await response.arrayBuffer());
    }

    write()
    {
        return Promise.reject(new Error("read only"));
    }
}

/**
 * Serve backends to the other end of a session.
 * @param {Session} session
 * @param {Map<string, Object>} backends
 */
export function serve_blocks(session, backends)
{
    session.handle("blk.read", (name, offset, len) =>
    {
        const b = backends.get(name);
        if(!b) throw new Error("no disk " + name);
        return b.read(offset, len);
    });
    session.handle("blk.write", (name, offset, bytes) =>
    {
        const b = backends.get(name);
        if(!b) throw new Error("no disk " + name);
        return b.write(offset, bytes).then(() => true);
    });
}

/**
 * A backend served by the other end. The session can be replaced (the
 * viewer reconnected); requests made while there is none wait for one.
 */
export class RemoteBackend
{
    constructor(name, size, readonly)
    {
        this.name = name;
        this.size = size;
        this.readonly = readonly;
        this.session = null;
        this.waiting = [];
    }

    set_session(session)
    {
        this.session = session;
        if(session)
        {
            session.onclose(() => { if(this.session === session) this.session = null; });
            const waiting = this.waiting;
            this.waiting = [];
            for(const fn of waiting) fn(session);
        }
    }

    with_session()
    {
        if(this.session) return Promise.resolve(this.session);
        return new Promise(resolve => this.waiting.push(resolve));
    }

    async read(offset, len)
    {
        for(;;)
        {
            const s = await this.with_session();
            try
            {
                return await s.call("blk.read", this.name, offset, len);
            }
            catch(e)
            {
                if(!s.closed) throw e;
                // link dropped mid request: retry on the next one
            }
        }
    }

    async write(offset, bytes)
    {
        for(;;)
        {
            const s = await this.with_session();
            try
            {
                return await s.call("blk.write", this.name, offset, bytes);
            }
            catch(e)
            {
                if(!s.closed) throw e;
            }
        }
    }
}

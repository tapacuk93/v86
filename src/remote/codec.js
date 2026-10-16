// Binary encoding of bus messages for the remote link.
//
// One transport frame carries any number of messages, so that the many small
// messages produced during one emulator slice (serial bytes, input events,
// screen ops) cost one websocket frame instead of one each.
//
// frame   := message*
// message := u16 name_id [u16 len, utf8 name if name_id == NAME_INLINE] value
// value   := u8 tag payload

// Names that cross the link often get a fixed id. The list may only be
// appended to, both sides must agree on it.
const STATIC_NAMES = [
    // control
    "hello", "welcome", "rpc", "rpc-result", "ping", "pong",
    // screen
    "s:ops", "s:frame", "s:ack", "s:font",
    // audio
    "a:pcm",
    // block devices
    "blk",
    // emulator -> adapters
    "emulator-ready", "emulator-loaded", "emulator-started", "emulator-stopped",
    "screen-set-size", "screen-put-char",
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
    "download-progress",
    // adapters -> emulator
    "keyboard-code", "mouse-click", "mouse-delta", "mouse-wheel", "mouse-absolute",
    "mouse-pointer-lock",
    "serial0-input", "serial1-input", "serial2-input", "serial3-input",
    "virtio-console0-input-bytes", "virtio-console0-resize",
    "vmware-clipboard-host", "speaker-has-initialized",
];

const NAME_INLINE = 0xFFFF;

const NAME_TO_ID = new Map(STATIC_NAMES.map((name, i) => [name, i]));

const T_UNDEFINED = 0;
const T_NULL = 1;
const T_FALSE = 2;
const T_TRUE = 3;
const T_INT32 = 4;
const T_FLOAT64 = 5;
const T_STRING = 6;
const T_ARRAY = 7;
const T_OBJECT = 8;
const T_UINT8 = 9;
const T_INT8 = 10;
const T_UINT16 = 11;
const T_INT16 = 12;
const T_UINT32 = 13;
const T_INT32_ARRAY = 14;
const T_FLOAT32 = 15;
const T_FLOAT64_ARRAY = 16;
const T_ARRAY_BUFFER = 17;

const TYPED_ARRAYS = [
    [Uint8Array, T_UINT8],
    [Uint8ClampedArray, T_UINT8],
    [Int8Array, T_INT8],
    [Uint16Array, T_UINT16],
    [Int16Array, T_INT16],
    [Uint32Array, T_UINT32],
    [Int32Array, T_INT32_ARRAY],
    [Float32Array, T_FLOAT32],
    [Float64Array, T_FLOAT64_ARRAY],
];

const TAG_TO_CTOR = [];
TAG_TO_CTOR[T_UINT8] = Uint8Array;
TAG_TO_CTOR[T_INT8] = Int8Array;
TAG_TO_CTOR[T_UINT16] = Uint16Array;
TAG_TO_CTOR[T_INT16] = Int16Array;
TAG_TO_CTOR[T_UINT32] = Uint32Array;
TAG_TO_CTOR[T_INT32_ARRAY] = Int32Array;
TAG_TO_CTOR[T_FLOAT32] = Float32Array;
TAG_TO_CTOR[T_FLOAT64_ARRAY] = Float64Array;

const text_encoder = new TextEncoder();
const text_decoder = new TextDecoder();

export class Writer
{
    constructor(initial_size = 4096)
    {
        this.bytes = new Uint8Array(initial_size);
        this.view = new DataView(this.bytes.buffer);
        this.pos = 0;
    }

    reserve(n)
    {
        const needed = this.pos + n;
        if(needed <= this.bytes.length)
        {
            return;
        }
        let size = this.bytes.length * 2;
        while(size < needed) size *= 2;
        const bytes = new Uint8Array(size);
        bytes.set(this.bytes.subarray(0, this.pos));
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer);
    }

    u8(v) { this.reserve(1); this.bytes[this.pos++] = v; }
    u16(v) { this.reserve(2); this.view.setUint16(this.pos, v, true); this.pos += 2; }
    u32(v) { this.reserve(4); this.view.setUint32(this.pos, v, true); this.pos += 4; }
    i32(v) { this.reserve(4); this.view.setInt32(this.pos, v, true); this.pos += 4; }
    f64(v) { this.reserve(8); this.view.setFloat64(this.pos, v, true); this.pos += 8; }

    raw(u8)
    {
        this.reserve(u8.length);
        this.bytes.set(u8, this.pos);
        this.pos += u8.length;
    }

    string(s)
    {
        // worst case 3 bytes per utf16 unit
        this.reserve(4 + s.length * 3);
        const { written } = text_encoder.encodeInto(s, this.bytes.subarray(this.pos + 4));
        this.view.setUint32(this.pos, written, true);
        this.pos += 4 + written;
    }

    value(v)
    {
        switch(typeof v)
        {
            case "undefined": this.u8(T_UNDEFINED); return;
            case "boolean": this.u8(v ? T_TRUE : T_FALSE); return;
            case "number":
                if((v | 0) === v && !Object.is(v, -0))
                {
                    this.u8(T_INT32);
                    this.i32(v);
                }
                else
                {
                    this.u8(T_FLOAT64);
                    this.f64(v);
                }
                return;
            case "string": this.u8(T_STRING); this.string(v); return;
        }

        if(v === null)
        {
            this.u8(T_NULL);
            return;
        }

        if(Array.isArray(v))
        {
            this.u8(T_ARRAY);
            this.u32(v.length);
            for(let i = 0; i < v.length; i++) this.value(v[i]);
            return;
        }

        if(ArrayBuffer.isView(v))
        {
            for(const [ctor, tag] of TYPED_ARRAYS)
            {
                if(v instanceof ctor)
                {
                    this.u8(tag);
                    this.u32(v.byteLength);
                    this.raw(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
                    return;
                }
            }
        }

        if(v instanceof ArrayBuffer)
        {
            this.u8(T_ARRAY_BUFFER);
            this.u32(v.byteLength);
            this.raw(new Uint8Array(v));
            return;
        }

        // plain object; functions and other host objects are dropped
        const keys = Object.keys(v).filter(k => typeof v[k] !== "function" && typeof v[k] !== "object" || v[k] === null || Array.isArray(v[k]) || ArrayBuffer.isView(v[k]) || v[k].constructor === Object);
        this.u8(T_OBJECT);
        this.u32(keys.length);
        for(const k of keys)
        {
            this.string(k);
            this.value(v[k]);
        }
    }

    message(name, value)
    {
        const id = NAME_TO_ID.get(name);
        if(id === undefined)
        {
            this.u16(NAME_INLINE);
            this.string(name);
        }
        else
        {
            this.u16(id);
        }
        this.value(value);
    }

    take()
    {
        const out = this.bytes.slice(0, this.pos);
        this.pos = 0;
        return out;
    }
}

export class Reader
{
    /** @param {Uint8Array} bytes */
    constructor(bytes)
    {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.pos = 0;
    }

    get done() { return this.pos >= this.bytes.length; }

    u8() { return this.bytes[this.pos++]; }
    u16() { const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
    u32() { const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
    i32() { const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
    f64() { const v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; }

    string()
    {
        const len = this.u32();
        const s = text_decoder.decode(this.bytes.subarray(this.pos, this.pos + len));
        this.pos += len;
        return s;
    }

    value()
    {
        const tag = this.u8();
        switch(tag)
        {
            case T_UNDEFINED: return undefined;
            case T_NULL: return null;
            case T_FALSE: return false;
            case T_TRUE: return true;
            case T_INT32: return this.i32();
            case T_FLOAT64: return this.f64();
            case T_STRING: return this.string();
            case T_ARRAY:
            {
                const len = this.u32();
                const out = new Array(len);
                for(let i = 0; i < len; i++) out[i] = this.value();
                return out;
            }
            case T_OBJECT:
            {
                const len = this.u32();
                const out = {};
                for(let i = 0; i < len; i++)
                {
                    const k = this.string();
                    out[k] = this.value();
                }
                return out;
            }
            case T_ARRAY_BUFFER:
            {
                const len = this.u32();
                const out = this.bytes.slice(this.pos, this.pos + len).buffer;
                this.pos += len;
                return out;
            }
        }

        const ctor = TAG_TO_CTOR[tag];
        if(!ctor)
        {
            throw new Error("remote codec: bad tag " + tag);
        }
        const len = this.u32();
        // copy: the result must be aligned and own its buffer (it may be transferred)
        const buffer = this.bytes.slice(this.pos, this.pos + len).buffer;
        this.pos += len;
        return new ctor(buffer);
    }

    message()
    {
        const id = this.u16();
        const name = id === NAME_INLINE ? this.string() : STATIC_NAMES[id];
        return [name, this.value()];
    }
}

/**
 * @param {Uint8Array} bytes
 * @param {function(string, *)} fn
 */
export function decode_frame(bytes, fn)
{
    const reader = new Reader(bytes);
    while(!reader.done)
    {
        const [name, value] = reader.message();
        fn(name, value);
    }
}

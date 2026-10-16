// Lossy video for full-motion screen content: an ffmpeg child encodes raw
// frames to low-latency H.264, which browsers decode with WebCodecs.
//
// ffmpeg is optional. Without it, or for a viewer that cannot decode video,
// the screen stays on lossless tiles throughout.

import { spawn, spawnSync } from "node:child_process";

let ffmpeg_checked = null;

/** Whether an ffmpeg with the requested encoder is on PATH. */
export function have_encoder(encoder = "libx264")
{
    if(ffmpeg_checked === null)
    {
        try
        {
            const r = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
            ffmpeg_checked = r.status === 0 ? r.stdout : "";
        }
        catch(e)
        {
            ffmpeg_checked = "";
        }
    }
    return ffmpeg_checked.includes(" " + encoder + " ");
}

const ENCODER_ARGS = {
    libx264: ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline"],
    h264_videotoolbox: ["-c:v", "h264_videotoolbox", "-realtime", "1", "-prio_speed", "1", "-profile:v", "baseline"],
};

/**
 * One encoding episode: frames in, access units out. A fresh encoder per
 * episode means every episode starts on a keyframe, which is what the
 * decoder needs after a stretch of lossless tiles.
 */
export class H264Encoder
{
    /**
     * @param {number} width
     * @param {number} height
     * @param {function(Uint8Array, boolean)} on_chunk  access unit, is_keyframe
     * @param {{ encoder: (string|undefined), crf: (number|undefined), bitrate: (string|undefined), fps: (number|undefined) }=} options
     */
    constructor(width, height, on_chunk, options = {})
    {
        // H.264 in 4:2:0 needs even dimensions
        this.width = width;
        this.height = height;
        this.on_chunk = on_chunk;
        this.pending = [];
        this.pending_length = 0;
        this.closed = false;
        this.frames_in = 0;
        this.chunks_out = 0;

        const encoder = options.encoder || "libx264";
        const rate = encoder === "libx264"
            ? ["-crf", String(options.crf || 24), "-maxrate", options.bitrate || "6M", "-bufsize", "1M"]
            : ["-b:v", options.bitrate || "6M"];

        const args = [
            "-hide_banner", "-loglevel", "error",
            "-f", "rawvideo", "-pix_fmt", "rgba", "-s", width + "x" + height,
            "-r", String(options.fps || 30),
            "-i", "pipe:0",
            ...ENCODER_ARGS[encoder], ...rate,
            "-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2",
            "-pix_fmt", "yuv420p", "-bf", "0", "-g", "300",
            // parameter sets on every keyframe, an access unit delimiter on every frame
            "-bsf:v", "h264_metadata=aud=insert",
            "-flush_packets", "1", "-fflags", "+flush_packets",
            "-f", "h264", "pipe:1",
        ];
        if(encoder === "libx264") args.splice(args.indexOf("-crf"), 0, "-x264-params", "repeat-headers=1");

        this.proc = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "inherit"] });
        this.proc.stdin.on("error", () => {});
        this.proc.stdout.on("data", data => this.parse(data));
        this.proc.on("exit", () => { this.closed = true; this.emit_pending(); });
    }

    /** @param {Uint8Array} rgba  width*height*4 bytes */
    encode(rgba)
    {
        if(this.closed) return;
        this.frames_in++;
        this.proc.stdin.write(rgba);
    }

    // An access unit is complete when the next one's delimiter arrives. To
    // avoid holding the last frame of a burst until the next one, a short
    // quiet period also completes it.
    parse(data)
    {
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.length);
        let start = 0;
        for(let i = 0; i + 4 < bytes.length; i++)
        {
            // 00 00 00 01 09: an access unit delimiter
            if(bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 && (bytes[i + 4] & 0x1F) === 9)
            {
                if(i > start) this.push(bytes.subarray(start, i));
                if(this.pending_length) this.emit_pending();
                start = i;
            }
        }
        this.push(bytes.subarray(start));
        clearTimeout(this.quiet_timer);
        this.quiet_timer = setTimeout(() => this.emit_pending(), 8);
    }

    push(part)
    {
        if(!part.length) return;
        this.pending.push(part.slice());
        this.pending_length += part.length;
    }

    emit_pending()
    {
        if(!this.pending_length) return;
        const au = new Uint8Array(this.pending_length);
        let p = 0;
        for(const part of this.pending)
        {
            au.set(part, p);
            p += part.length;
        }
        this.pending = [];
        this.pending_length = 0;
        if(!has_slice(au)) return;
        this.chunks_out++;
        this.on_chunk(au, is_keyframe(au));
    }

    close()
    {
        if(this.closed) return;
        this.closed = true;
        clearTimeout(this.quiet_timer);
        this.proc.stdin.end();
        this.proc.kill("SIGKILL");
    }
}

function nal_types(au)
{
    const types = [];
    for(let i = 0; i + 3 < au.length; i++)
    {
        if(au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1)
        {
            types.push(au[i + 3] & 0x1F);
            i += 3;
        }
    }
    return types;
}

function has_slice(au)
{
    return nal_types(au).some(t => t === 1 || t === 5);
}

function is_keyframe(au)
{
    return nal_types(au).includes(5);
}

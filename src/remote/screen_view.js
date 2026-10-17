// Viewer side of RemoteScreenAdapter: replays its stream into an ordinary
// screen adapter (ScreenAdapter in a browser, DummyScreenAdapter in tests).

import { decompress } from "./compress.js";
import {
    OP_SET_MODE, OP_CLEAR_TEXT_STATE, OP_SET_SIZE_TEXT, OP_SET_SIZE_GRAPHICAL,
    OP_SET_FONT_PAGE, OP_CLEAR_SCREEN, OP_CURSOR, OP_CURSOR_SCANLINE, OP_FONT,
} from "./screen_ops.js";

function make_image_data(width, height)
{
    const data = new Uint8ClampedArray(width * height * 4);
    // the (data, width, height) form also fits node stand-ins for ImageData
    return typeof ImageData !== "undefined" ? new ImageData(data, width, height) : { data, width, height };
}

/* global VideoDecoder, EncodedVideoChunk */

export class ScreenView
{
    /**
     * @param {Object} adapter   a screen adapter
     * @param {Session} session
     * @param {CanvasRenderingContext2D=} canvas_context  the adapter's canvas; video
     *     frames are drawn there directly. Without one (or without WebCodecs) the
     *     machine is told not to send video.
     */
    constructor(adapter, session, canvas_context)
    {
        this.adapter = adapter;
        this.session = session;

        this.text_cols = 0;
        this.text_rows = 0;

        this.fonts = new Map();     // version -> bitmap
        this.font_version_applied = 0;

        this.width = 0;
        this.height = 0;
        this.image = null;

        this.chain = Promise.resolve();
        this.stats = { frames: 0, video_frames: 0, bytes: 0, decode_ms: 0, last_frame_at: 0 };

        this.canvas_context = canvas_context || null;
        this.decoder = null;
        this.video_timestamp = 0;
        this.on_frame = null;

        session.on("s:font", ([version, bitmap]) =>
        {
            this.fonts.clear();
            this.fonts.set(version, bitmap);
        });
        // ops and frames are applied in arrival order; frames decode
        // asynchronously, so ops queue behind any frame still decoding
        session.on("s:ops", msg => this.queue(() => this.apply_ops(msg)));
        session.on("s:frame", msg =>
        {
            const pending = decompress(msg[6]);
            this.queue(() => pending.then(raw => this.apply_frame(msg, raw)));
        });

        session.on("v:start", msg => this.queue(() => this.video_start(msg)));
        session.on("v:chunk", msg => this.queue(() => this.video_chunk(msg)));
        // lossless tiles that follow must land after the last video frame is drawn
        session.on("v:end", () => this.queue(() => this.video_end()));
    }

    /** Run steps in arrival order; a step that fails is reported and does not stop the ones after it. */
    queue(step)
    {
        this.chain = this.chain.then(step).catch(e => console.error("screen view:", e));
    }

    /** Whether this viewer can take video; sent to the machine in hello. */
    supports_video()
    {
        return !!this.canvas_context && typeof VideoDecoder !== "undefined";
    }

    async video_start([width, height, codec])
    {
        if(this.decoder) this.video_end();
        const config = { codec, codedWidth: width & ~1, codedHeight: height & ~1, optimizeForLatency: true };
        const support = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
        if(!support.supported)
        {
            this.session.send("v:fail", "unsupported " + codec);
            return;
        }
        this.decoder = new VideoDecoder({
            output: frame =>
            {
                this.canvas_context.drawImage(frame, 0, 0);
                frame.close();
                this.stats.frames++;
                this.stats.video_frames++;
                this.stats.last_frame_at = performance.now();
                this.on_frame && this.on_frame(-1);
                this.session.send("v:ack", null);
            },
            error: e =>
            {
                this.decoder = null;
                this.session.send("v:fail", String(e && e.message || e));
            },
        });
        this.decoder.configure(config);
    }

    video_chunk([key, data])
    {
        if(!this.decoder || this.decoder.state !== "configured")
        {
            // keep the machine's flow control moving even when not decoding
            this.session.send("v:ack", null);
            return;
        }
        this.video_timestamp += 33333;
        this.decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: this.video_timestamp, data }));
    }

    async video_end()
    {
        const decoder = this.decoder;
        this.decoder = null;
        if(!decoder || decoder.state === "closed") return;
        try
        {
            await decoder.flush();
        }
        catch(e)
        {
            // already failed; the lossless refresh that follows repairs the screen
        }
        if(decoder.state !== "closed") decoder.close();
    }

    apply_ops([ops, rows])
    {
        const a = this.adapter;
        for(let i = 0; i < ops.length;)
        {
            switch(ops[i])
            {
                case OP_SET_MODE:
                    a.set_mode(!!ops[i + 1]);
                    i += 2;
                    break;
                case OP_CLEAR_TEXT_STATE:
                    a.clear_text_state();
                    this.text_cols = this.text_rows = 0;
                    i += 1;
                    break;
                case OP_SET_SIZE_TEXT:
                    this.text_cols = ops[i + 1];
                    this.text_rows = ops[i + 2];
                    a.set_size_text(this.text_cols, this.text_rows);
                    i += 3;
                    break;
                case OP_SET_SIZE_GRAPHICAL:
                    this.resize(ops[i + 1], ops[i + 2]);
                    a.set_size_graphical(ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4]);
                    i += 5;
                    break;
                case OP_SET_FONT_PAGE:
                    a.set_font_page(ops[i + 1], ops[i + 2]);
                    i += 3;
                    break;
                case OP_CLEAR_SCREEN:
                    a.clear_screen();
                    i += 1;
                    break;
                case OP_CURSOR:
                    a.update_cursor(ops[i + 1], ops[i + 2]);
                    i += 3;
                    break;
                case OP_CURSOR_SCANLINE:
                    a.update_cursor_scanline(ops[i + 1], ops[i + 2], !!ops[i + 3]);
                    i += 4;
                    break;
                case OP_FONT:
                {
                    const version = ops[i + 1];
                    const bitmap = this.fonts.get(version);
                    if(bitmap)
                    {
                        a.set_font_bitmap(ops[i + 2], !!ops[i + 3], !!ops[i + 4], !!ops[i + 5],
                            bitmap, version !== this.font_version_applied);
                        this.font_version_applied = version;
                    }
                    i += 6;
                    break;
                }
                default:
                    throw new Error("screen view: bad op " + ops[i]);
            }
        }

        if(rows)
        {
            const [indices, data] = rows;
            const cols = this.text_cols;
            for(let r = 0; r < indices.length; r++)
            {
                const row = indices[r];
                if(row >= this.text_rows) continue;
                let p = r * cols * 4;
                for(let col = 0; col < cols; col++, p += 4)
                {
                    a.put_char(row, col, data[p], data[p + 1], data[p + 2], data[p + 3]);
                }
            }
        }
    }

    resize(width, height)
    {
        if(width === this.width && height === this.height) return;
        this.width = width;
        this.height = height;
        this.image = make_image_data(width, height);
        this.pixels = new Uint32Array(this.image.data.buffer, this.image.data.byteOffset, width * height);
    }

    apply_frame([id, W, H, tile_w, tile_h, tiles], raw)
    {
        // a frame produced for a mode that has since changed is acked and dropped
        if(W === this.width && H === this.height)
        {
            const t0 = performance.now();
            const pixels = this.pixels;
            const tiles_x = Math.ceil(W / tile_w);
            let p = 0;
            let min_x = W, min_y = H, max_x = 0, max_y = 0;
            for(let k = 0; k < tiles.length; k++)
            {
                const t = tiles[k];
                const x0 = (t % tiles_x) * tile_w, x1 = Math.min(x0 + tile_w, W);
                const y0 = (t / tiles_x | 0) * tile_h, y1 = Math.min(y0 + tile_h, H);
                for(let y = y0; y < y1; y++)
                {
                    for(let i = y * W + x0, end = y * W + x1; i < end; i++, p += 3)
                    {
                        pixels[i] = 0xFF000000 | raw[p + 2] << 16 | raw[p + 1] << 8 | raw[p];
                    }
                }
                if(x0 < min_x) min_x = x0;
                if(y0 < min_y) min_y = y0;
                if(x1 > max_x) max_x = x1;
                if(y1 > max_y) max_y = y1;
            }

            if(min_x < max_x)
            {
                this.adapter.update_buffer([{
                    image_data: this.image,
                    screen_x: min_x, screen_y: min_y,
                    buffer_x: min_x, buffer_y: min_y,
                    buffer_width: max_x - min_x,
                    buffer_height: max_y - min_y,
                }]);
            }
            this.stats.frames++;
            this.stats.decode_ms += performance.now() - t0;
            this.stats.last_frame_at = performance.now();
            this.on_frame && this.on_frame(id);
        }
        this.session.send("s:ack", id);
    }

    /** The current framebuffer, for screenshots. */
    get_image()
    {
        return this.image;
    }
}

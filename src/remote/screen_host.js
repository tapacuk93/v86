// Screen adapter for the machine side of a remote session.
//
// VGAScreen talks to its screen adapter by direct calls (put_char,
// set_size_*, update_buffer, ...) rather than over the bus, so the split for
// the screen is here: this adapter keeps the authoritative screen state and
// streams it to any number of viewers.
//
// Text mode is sent as operations and whole changed rows, a few hundred
// bytes per update. Graphics are composed into a shadow framebuffer exactly
// as the browser adapter would draw them, diffed per tile against what each
// viewer was last sent, and the changed tiles go out deflated. Compression
// runs off the emulator thread where the platform allows it, and a viewer
// that has MAX_IN_FLIGHT frames unacknowledged is skipped: its dirty region
// keeps accumulating, so a slow link lowers the frame rate instead of
// building up latency.

import { get_charmap } from "../lib.js";
import { compress } from "./compress.js";
import { H264Encoder, have_encoder } from "./video_host.js";

export { TILE_W, TILE_H } from "./screen_ops.js";
import { TILE_W, TILE_H } from "./screen_ops.js";
const MAX_IN_FLIGHT = 2;

// video: entered when at least VIDEO_ENTER_FRACTION of the tiles changed in
// VIDEO_ENTER_FRAMES of the last VIDEO_WINDOW frames; left after the screen
// has been still for VIDEO_EXIT_QUIET_MS, or nearly still for a while
const VIDEO_WINDOW = 8;
const VIDEO_ENTER_FRACTION = 0.25;
const VIDEO_ENTER_FRAMES = 4;
const VIDEO_EXIT_FRACTION = 0.03;
const VIDEO_EXIT_CALM_FRAMES = 20;
const VIDEO_EXIT_QUIET_MS = 400;
const VIDEO_FPS = 30;
const VIDEO_MAX_IN_FLIGHT = 3;

import {
    OP_SET_MODE, OP_CLEAR_TEXT_STATE, OP_SET_SIZE_TEXT, OP_SET_SIZE_GRAPHICAL,
    OP_SET_FONT_PAGE, OP_CLEAR_SCREEN, OP_CURSOR, OP_CURSOR_SCANLINE, OP_FONT,
} from "./screen_ops.js";

const CELL = 4; // chr, flags, bg, fg

/**
 * @constructor
 * @param {Object=} options
 */
export function RemoteScreenAdapter(options)
{
    this.FLAG_BLINKING = 0x01;
    this.FLAG_FONT_PAGE_B = 0x02;

    this.charmap = get_charmap(options && options.encoding);

    this.viewers = new Set();

    // text state
    this.graphical = false;
    this.text_cols = 0;
    this.text_rows = 0;
    this.text = new Int32Array(0);
    this.changed_rows = new Uint8Array(0);
    this.cursor = [0, 0];
    this.cursor_scanline = [0, 0, false];
    this.cursor_dirty = false;
    this.font = null;           // [height, width_9px, width_dbl, copy_8th_col]
    this.font_bitmap = null;    // copy of plane 2
    this.font_bitmap_version = 0;
    this.font_page = [0, 0];

    // operations since the last flush, applied by every viewer in order
    this.ops = [];

    // graphics state
    this.width = 0;
    this.height = 0;
    this.generation = 0;
    this.shadow = new Uint32Array(0);

    this.paused = false;

    this.stats = { frames: 0, tiles: 0, raw_bytes: 0, sent_bytes: 0, encode_ms: 0, video_episodes: 0, video_frames: 0 };

    // lossy video for full-motion content, when ffmpeg is available
    const video = options && options.video;
    const encoder = video && video.encoder || "libx264";
    this.video = video !== false && have_encoder(encoder)
        ? Object.assign({ codec: "avc1.42E033" }, video, { encoder })
        : null;

    this.set_size_text(80, 25);
}

// --- adapter interface, called by VGAScreen ---

RemoteScreenAdapter.prototype.put_char = function(row, col, chr, flags, bg_color, fg_color)
{
    if(row >= this.text_rows || col >= this.text_cols) return;
    const p = CELL * (row * this.text_cols + col);
    const text = this.text;
    text[p] = chr;
    text[p + 1] = flags;
    text[p + 2] = bg_color;
    text[p + 3] = fg_color;
    this.changed_rows[row] = 1;
};

RemoteScreenAdapter.prototype.update_cursor = function(row, col)
{
    if(row !== this.cursor[0] || col !== this.cursor[1])
    {
        this.cursor = [row, col];
        this.cursor_dirty = true;
    }
};

RemoteScreenAdapter.prototype.update_cursor_scanline = function(start, end, enabled)
{
    const c = this.cursor_scanline;
    if(start !== c[0] || end !== c[1] || enabled !== c[2])
    {
        this.cursor_scanline = [start, end, enabled];
        this.cursor_dirty = true;
    }
};

RemoteScreenAdapter.prototype.set_mode = function(graphical)
{
    this.graphical = graphical;
    this.ops.push(OP_SET_MODE, graphical ? 1 : 0);
};

RemoteScreenAdapter.prototype.clear_text_state = function()
{
    this.text_cols = 0;
    this.text_rows = 0;
    this.font = null;
    this.ops.push(OP_CLEAR_TEXT_STATE);
};

RemoteScreenAdapter.prototype.set_font_bitmap = function(height, width_9px, width_dbl, copy_8th_col, bitmap, bitmap_changed)
{
    if(bitmap_changed || !this.font_bitmap)
    {
        this.font_bitmap = bitmap.slice();
        this.font_bitmap_version++;
    }
    this.font = [height, width_9px ? 1 : 0, width_dbl ? 1 : 0, copy_8th_col ? 1 : 0];
    this.ops.push(OP_FONT, this.font_bitmap_version, ...this.font);
};

RemoteScreenAdapter.prototype.set_font_page = function(page_a, page_b)
{
    this.font_page = [page_a, page_b];
    this.ops.push(OP_SET_FONT_PAGE, page_a, page_b);
};

RemoteScreenAdapter.prototype.clear_screen = function()
{
    this.shadow.fill(0xFF000000);
    for(const v of this.viewers) v.mark_all();
    this.ops.push(OP_CLEAR_SCREEN);
};

RemoteScreenAdapter.prototype.set_size_text = function(cols, rows)
{
    if(cols === this.text_cols && rows === this.text_rows) return;
    this.text_cols = cols;
    this.text_rows = rows;
    this.text = new Int32Array(cols * rows * CELL);
    this.changed_rows = new Uint8Array(rows).fill(1);
    this.ops.push(OP_SET_SIZE_TEXT, cols, rows);
};

RemoteScreenAdapter.prototype.set_size_graphical = function(width, height, buffer_width, buffer_height)
{
    if(width !== this.width || height !== this.height)
    {
        this.width = width;
        this.height = height;
        this.shadow = new Uint32Array(width * height).fill(0xFF000000);
        this.generation++;
        for(const v of this.viewers) v.resize();
    }
    this.ops.push(OP_SET_SIZE_GRAPHICAL, width, height, buffer_width, buffer_height);
};

RemoteScreenAdapter.prototype.set_scale = function() {};
RemoteScreenAdapter.prototype.destroy = function()
{
    this.ticker && clearInterval(this.ticker);
    this.ticker = null;
    for(const v of this.viewers) v.detach();
};
RemoteScreenAdapter.prototype.pause = function() { this.paused = true; };
RemoteScreenAdapter.prototype.continue = function() { this.paused = false; };

/**
 * Compose the layers into the shadow framebuffer, with the same geometry
 * as ScreenAdapter's putImageData calls.
 */
RemoteScreenAdapter.prototype.update_buffer = function(layers)
{
    const W = this.width, H = this.height;
    const shadow = this.shadow;
    let dirty_min = H, dirty_max = 0;

    for(let i = 0; i < layers.length; i++)
    {
        const layer = layers[i];
        const img = layer.image_data;
        const src_stride = img.width;
        const src = new Uint32Array(img.data.buffer, img.data.byteOffset, img.data.byteLength >> 2);

        // destination of buffer pixel (x, y) is (x + dx, y + dy)
        const dx = layer.screen_x - layer.buffer_x;
        const dy = layer.screen_y - layer.buffer_y;

        const sx0 = Math.max(layer.buffer_x, -dx);
        const sx1 = Math.min(layer.buffer_x + layer.buffer_width, W - dx, src_stride);
        const sy0 = Math.max(layer.buffer_y, -dy);
        const sy1 = Math.min(layer.buffer_y + layer.buffer_height, H - dy, img.height);
        if(sx0 >= sx1 || sy0 >= sy1) continue;

        for(let y = sy0; y < sy1; y++)
        {
            const s = y * src_stride;
            shadow.set(src.subarray(s + sx0, s + sx1), (y + dy) * W + sx0 + dx);
        }
        dirty_min = Math.min(dirty_min, sy0 + dy);
        dirty_max = Math.max(dirty_max, sy1 + dy);
    }

    if(dirty_min < dirty_max)
    {
        for(const v of this.viewers) v.mark_dirty(dirty_min, dirty_max);
    }
};

RemoteScreenAdapter.prototype.get_text_screen = function()
{
    const out = [];
    for(let i = 0; i < this.text_rows; i++) out.push(this.get_text_row(i));
    return out;
};

RemoteScreenAdapter.prototype.get_text_row = function(y)
{
    let s = "";
    for(let x = 0; x < this.text_cols; x++)
    {
        s += this.charmap[this.text[CELL * (y * this.text_cols + x)]];
    }
    return s;
};

// --- streaming ---

/**
 * Start driving the VGA: it renders on demand, so something has to ask it
 * for frames at the display rate (in a browser that is requestAnimationFrame).
 * @param {function()} fill  calls VGAScreen.screen_fill_buffer
 */
RemoteScreenAdapter.prototype.start = function(fill, hz = 60)
{
    // called again when a new machine takes over this adapter
    this.fill = fill;
    if(!this.ticker) this.ticker = setInterval(() => this.tick(), 1000 / hz);
};

RemoteScreenAdapter.prototype.tick = function()
{
    if(this.fill) this.fill();
    this.flush();
};

/**
 * @param {Session} session
 * @param {{ video: (boolean|undefined) }=} options  what the viewer can decode
 */
RemoteScreenAdapter.prototype.attach = function(session, options)
{
    const viewer = new Viewer(this, session, options);
    this.viewers.add(viewer);
    session.on("s:ack", id => viewer.ack(id));
    session.on("v:ack", () => viewer.video_ack());
    session.on("v:fail", reason =>
    {
        // the viewer cannot decode: lossless only from now on
        viewer.video_ok = false;
        if(viewer.video_state === "on") viewer.stop_video(true);
    });
    session.onclose(() => { viewer.detach(); this.viewers.delete(viewer); });
    return viewer;
};

RemoteScreenAdapter.prototype.snapshot_ops = function()
{
    const ops = [OP_SET_MODE, this.graphical ? 1 : 0];
    if(this.text_cols) ops.push(OP_SET_SIZE_TEXT, this.text_cols, this.text_rows);
    if(this.font) ops.push(OP_FONT, this.font_bitmap_version, ...this.font);
    ops.push(OP_SET_FONT_PAGE, this.font_page[0], this.font_page[1]);
    if(this.graphical && this.width) ops.push(OP_SET_SIZE_GRAPHICAL, this.width, this.height, this.width, this.height);
    ops.push(OP_CURSOR_SCANLINE, this.cursor_scanline[0], this.cursor_scanline[1], this.cursor_scanline[2] ? 1 : 0);
    ops.push(OP_CURSOR, this.cursor[0], this.cursor[1]);
    return ops;
};

RemoteScreenAdapter.prototype.encode_rows = function(all)
{
    const rows = [];
    for(let r = 0; r < this.text_rows; r++)
    {
        if(all || this.changed_rows[r]) rows.push(r);
    }
    if(!rows.length) return null;
    const row_len = this.text_cols * CELL;
    const data = new Int32Array(rows.length * row_len);
    for(let i = 0; i < rows.length; i++)
    {
        data.set(this.text.subarray(rows[i] * row_len, (rows[i] + 1) * row_len), i * row_len);
    }
    return [new Int32Array(rows), data];
};

RemoteScreenAdapter.prototype.flush = function()
{
    if(this.cursor_dirty)
    {
        const c = this.cursor_scanline;
        this.ops.push(OP_CURSOR_SCANLINE, c[0], c[1], c[2] ? 1 : 0, OP_CURSOR, this.cursor[0], this.cursor[1]);
        this.cursor_dirty = false;
    }

    const ops = this.ops;
    this.ops = [];
    const rows = this.viewers.size ? this.encode_rows(false) : null;
    this.changed_rows.fill(0);

    for(const v of this.viewers)
    {
        if(v.needs_snapshot)
        {
            v.needs_snapshot = false;
            v.send_font();
            v.session.send("s:ops", [this.snapshot_ops(), this.encode_rows(true)]);
        }
        else if(ops.length || rows)
        {
            v.send_font();
            v.session.send("s:ops", [ops, rows]);
        }

        if(this.graphical) v.send_frame();
    }
};

/** Per viewer: what it has been sent, and its flow control. */
class Viewer
{
    constructor(host, session, options = {})
    {
        this.host = host;
        this.session = session;
        this.needs_snapshot = true;
        this.font_version = 0;
        this.in_flight = 0;
        this.next_frame_id = 1;
        this.chain = Promise.resolve();

        // video: only for viewers that can decode it, and only with an encoder here
        this.video_ok = !!options.video && !!host.video;
        this.video = null;              // H264Encoder while in video mode
        this.video_state = "off";       // off | on | ending
        this.video_in_flight = 0;
        this.video_last_encode = 0;
        this.video_last_motion = 0;
        this.video_calm_frames = 0;
        this.motion = [];               // changed fraction of recent frames

        this.resize();
    }

    resize()
    {
        this.sent = new Uint32Array(this.host.width * this.host.height);
        this.mark_all();
        if(this.video_state !== "off") this.stop_video(false);
    }

    mark_all()
    {
        this.dirty_min = 0;
        this.dirty_max = this.host.height;
    }

    mark_dirty(y0, y1)
    {
        if(y0 < this.dirty_min) this.dirty_min = y0;
        if(y1 > this.dirty_max) this.dirty_max = y1;
    }

    ack()
    {
        if(this.in_flight > 0) this.in_flight--;
    }

    video_ack()
    {
        if(this.video_in_flight > 0) this.video_in_flight--;
    }

    send_font()
    {
        const host = this.host;
        if(host.font_bitmap && this.font_version !== host.font_bitmap_version)
        {
            this.font_version = host.font_bitmap_version;
            this.session.send("s:font", [host.font_bitmap_version, host.font_bitmap]);
        }
    }

    /** Tiles that differ from what this viewer was sent, within the dirty rows. */
    changed_tiles()
    {
        const host = this.host;
        const W = host.width, H = host.height;
        const shadow = host.shadow, sent = this.sent;

        const ty0 = Math.floor(this.dirty_min / TILE_H);
        const ty1 = Math.ceil(Math.min(this.dirty_max, H) / TILE_H);
        const tiles_x = Math.ceil(W / TILE_W);
        this.dirty_min = H;
        this.dirty_max = 0;

        const changed = [];
        for(let ty = ty0; ty < ty1; ty++)
        {
            const y0 = ty * TILE_H, y1 = Math.min(y0 + TILE_H, H);
            for(let tx = 0; tx < tiles_x; tx++)
            {
                const x0 = tx * TILE_W, x1 = Math.min(x0 + TILE_W, W);
                let differs = false;
                for(let y = y0; y < y1 && !differs; y++)
                {
                    const row = y * W;
                    for(let i = row + x0, end = row + x1; i < end; i++)
                    {
                        if(shadow[i] !== sent[i]) { differs = true; break; }
                    }
                }
                if(differs) changed.push(ty * tiles_x + tx);
            }
        }
        return changed;
    }

    send_frame()
    {
        const host = this.host;
        if(!host.width || this.video_state === "ending") return;
        const now = performance.now();

        if(this.video_state === "on")
        {
            this.video_tick(now);
            return;
        }

        if(this.dirty_min >= this.dirty_max || this.in_flight >= MAX_IN_FLIGHT) return;

        const changed = this.changed_tiles();
        const total = Math.ceil(host.width / TILE_W) * Math.ceil(host.height / TILE_H);
        this.motion.push(changed.length / total);
        if(this.motion.length > VIDEO_WINDOW) this.motion.shift();

        if(this.video_ok && this.motion.filter(f => f >= VIDEO_ENTER_FRACTION).length >= VIDEO_ENTER_FRAMES)
        {
            this.start_video();
            this.video_tick(now);
            return;
        }

        if(changed.length) this.send_tiles(changed);
    }

    /** Record tiles as seen without sending them (video mode measures motion against this). */
    copy_tiles(changed)
    {
        const host = this.host;
        const W = host.width, H = host.height;
        const tiles_x = Math.ceil(W / TILE_W);
        for(const t of changed)
        {
            const x0 = (t % tiles_x) * TILE_W, x1 = Math.min(x0 + TILE_W, W);
            const y0 = (t / tiles_x | 0) * TILE_H, y1 = Math.min(y0 + TILE_H, H);
            for(let y = y0; y < y1; y++)
            {
                this.sent.set(host.shadow.subarray(y * W + x0, y * W + x1), y * W + x0);
            }
        }
    }

    send_tiles(changed)
    {
        const host = this.host;
        const W = host.width, H = host.height;
        const shadow = host.shadow, sent = this.sent;
        const tiles_x = Math.ceil(W / TILE_W);
        const t0 = performance.now();

        // pack changed tiles as rgb, row by row within each tile
        let size = 0;
        for(const t of changed)
        {
            const tx = t % tiles_x, ty = t / tiles_x | 0;
            size += (Math.min(TILE_W, W - tx * TILE_W)) * (Math.min(TILE_H, H - ty * TILE_H)) * 3;
        }
        const raw = new Uint8Array(size);
        let p = 0;
        for(const t of changed)
        {
            const tx = t % tiles_x, ty = t / tiles_x | 0;
            const x0 = tx * TILE_W, x1 = Math.min(x0 + TILE_W, W);
            const y0 = ty * TILE_H, y1 = Math.min(y0 + TILE_H, H);
            for(let y = y0; y < y1; y++)
            {
                const row = y * W;
                for(let i = row + x0, end = row + x1; i < end; i++)
                {
                    const c = shadow[i];
                    sent[i] = c;
                    // memory order is r, g, b, a
                    raw[p] = c;
                    raw[p + 1] = c >>> 8;
                    raw[p + 2] = c >>> 16;
                    p += 3;
                }
            }
        }

        const id = this.next_frame_id++;
        const generation = host.generation;
        this.in_flight++;
        host.stats.frames++;
        host.stats.tiles += changed.length;
        host.stats.raw_bytes += raw.length;
        const pending = compress(raw);
        this.chain = this.chain.then(() => pending).then(compressed =>
        {
            host.stats.encode_ms += performance.now() - t0;
            if(generation !== host.generation)
            {
                // the mode changed while this was compressing; the resize
                // already marked everything for resending
                this.in_flight--;
                return;
            }
            host.stats.sent_bytes += compressed.length;
            this.session.send("s:frame", [id, W, H, TILE_W, TILE_H, new Uint32Array(changed), compressed]);
        });
    }

    // --- video ---

    start_video()
    {
        const host = this.host;
        const W = host.width, H = host.height;
        const generation = host.generation;
        this.video_state = "on";
        this.video_in_flight = 0;
        this.video_calm_frames = 0;
        this.video_last_motion = performance.now();
        this.motion = [];
        host.stats.video_episodes++;
        // after any lossless frames still compressing
        this.chain = this.chain.then(() =>
        {
            if(generation === host.generation) this.session.send("v:start", [W, H, host.video.codec]);
        });
        this.video = new H264Encoder(W, H, (au, key) =>
        {
            this.chain = this.chain.then(() =>
            {
                if(generation !== host.generation) return;
                host.stats.video_frames++;
                host.stats.sent_bytes += au.length;
                this.session.send("v:chunk", [key, au]);
            });
        }, host.video);
    }

    video_tick(now)
    {
        const host = this.host;
        const moving = this.dirty_min < this.dirty_max;
        if(moving)
        {
            // the motion measure keeps running so the episode can end
            const tiles = this.changed_tiles();
            this.copy_tiles(tiles);
            const changed = tiles.length;
            const total = Math.ceil(host.width / TILE_W) * Math.ceil(host.height / TILE_H);
            if(changed / total < VIDEO_EXIT_FRACTION) this.video_calm_frames++;
            else this.video_calm_frames = 0;
            if(changed) this.video_last_motion = now;
            this.video_pending = this.video_pending || changed > 0;
        }

        if(now - this.video_last_motion > VIDEO_EXIT_QUIET_MS || this.video_calm_frames >= VIDEO_EXIT_CALM_FRAMES)
        {
            this.stop_video(true);
            return;
        }

        if(this.video_pending && this.video_in_flight < VIDEO_MAX_IN_FLIGHT && now - this.video_last_encode >= 1000 / VIDEO_FPS - 2)
        {
            this.video_pending = false;
            this.video_last_encode = now;
            this.video_in_flight++;
            const s = host.shadow;
            // the frame we encode is what the viewer will see, so nothing is "sent" losslessly
            this.video.encode(new Uint8Array(s.buffer, s.byteOffset, s.byteLength).slice());
        }
    }

    /**
     * @param {boolean} refresh  follow with a lossless refresh of the whole
     *                           screen, replacing what the video approximated
     */
    stop_video(refresh)
    {
        const video = this.video;
        this.video = null;
        this.video_state = refresh ? "ending" : "off";
        const generation = this.host.generation;
        if(!video) return;

        // let the encoder finish the frames it has, then tell the viewer
        video.proc.stdin.end();
        const done = new Promise(resolve =>
        {
            video.proc.on("exit", resolve);
            setTimeout(resolve, 500);
        });
        this.chain = this.chain.then(() => done).then(() =>
        {
            video.close();
            if(generation === this.host.generation) this.session.send("v:end", null);
            this.sent.fill(0);
            this.mark_all();
            this.motion = [];
            if(this.video_state === "ending") this.video_state = "off";
        });
    }

    detach()
    {
        if(this.video) this.video.close();
        this.video = null;
    }
}

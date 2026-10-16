// Sound blaster audio across the link.
//
// Locally the browser's audio worklet pulls: when its queue runs low it asks
// for more ("dac-request-data") and the SB16 answers with what its DMA has.
// Over a network every such request would wait a round trip, so the machine
// side pulls instead, paced by its own clock, and pushes the samples as
// 16-bit pcm. The pacing matters for correctness, not just latency: the SB16
// advances its DMA once per request, so requesting faster than real time
// would play the guest's audio fast.

const LEAD_SECONDS = 0.08;          // how far ahead of real time to stay
const MAX_BEHIND_SECONDS = 0.25;    // further behind than this, resync rather than burst

/**
 * Machine side.
 * @param {BusConnector} bus  the adapter end of the emulator's bus
 * @param {function(string, *)} send  sends to every viewer
 */
export class AudioPump
{
    constructor(bus, send)
    {
        this.bus = bus;
        this.send = send;
        this.enabled = false;
        this.rate = 22050;
        this.samples_sent = 0;
        this.start_time = 0;
        this.got = 0;

        bus.register("dac-send-data", data => this.on_data(data), this);
        bus.register("dac-enable", () => { this.enabled = true; this.resync(); }, this);
        bus.register("dac-disable", () => { this.enabled = false; }, this);
        bus.register("dac-tell-sampling-rate", rate => { this.rate = rate; this.resync(); }, this);

        this.timer = setInterval(() => this.pump(), 10);
    }

    resync()
    {
        this.start_time = performance.now();
        this.samples_sent = 0;
    }

    on_data([left, right])
    {
        const n = left.length;
        const pcm = new Int16Array(n * 2);
        for(let i = 0; i < n; i++)
        {
            pcm[2 * i] = Math.max(-1, Math.min(1, left[i])) * 0x7FFF;
            pcm[2 * i + 1] = Math.max(-1, Math.min(1, right[i])) * 0x7FFF;
        }
        this.samples_sent += n;
        this.got += n;
        this.send("a:pcm", [this.rate, pcm]);
    }

    pump()
    {
        if(!this.enabled) return;
        const elapsed = (performance.now() - this.start_time) / 1000;
        const target = (elapsed + LEAD_SECONDS) * this.rate;
        if(target - this.samples_sent > (LEAD_SECONDS + MAX_BEHIND_SECONDS) * this.rate)
        {
            // the guest stalled or nothing was playing: start a fresh timeline
            this.start_time = performance.now();
            this.samples_sent = 0;
            return;
        }
        for(let i = 0; i < 8 && this.samples_sent < target; i++)
        {
            this.got = 0;
            this.bus.send("dac-request-data");
            if(!this.got) break;
        }
    }

    destroy()
    {
        clearInterval(this.timer);
    }
}

/**
 * Viewer side: turn pushed pcm back into the "dac-send-data" the speaker
 * adapter expects.
 * @param {Session} session
 * @param {BusConnector} bus  the emulator end of the viewer's local bus
 */
export function attach_audio_sink(session, bus)
{
    session.on("a:pcm", ([rate, pcm]) =>
    {
        const n = pcm.length >> 1;
        const left = new Float32Array(n), right = new Float32Array(n);
        for(let i = 0; i < n; i++)
        {
            left[i] = pcm[2 * i] / 0x7FFF;
            right[i] = pcm[2 * i + 1] / 0x7FFF;
        }
        bus.send("dac-send-data", [left, right]);
    });
}

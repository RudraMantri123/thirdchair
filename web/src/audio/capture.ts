import {
  CHANNEL_MIC,
  CHANNEL_TAB,
  MIC_SAMPLE_RATE,
  type AudioChannel,
} from "../../../shared/protocol.ts";

/** One captured stream: its own audio graph, so each can be torn down alone. */
interface Tap {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  worklet: AudioWorkletNode;
}

/**
 * Captures microphone audio — and optionally a shared meeting tab's audio —
 * as two SEPARATE channels, each resampled to 16 kHz mono Int16 PCM.
 * Keeping the streams unmixed is what lets the server attribute every
 * transcript line to "you" vs. "the room" without diarization.
 */
export class AudioCapture {
  private taps = new Map<AudioChannel, Tap>();

  constructor(
    private onChunk: (channel: AudioChannel, pcm: ArrayBuffer) => void,
    /**
     * A stream stopped on its own: the mic was unplugged or revoked, or the
     * user pressed the browser's "Stop sharing". Not called for `stop()`.
     */
    private onEnded: (channel: AudioChannel) => void = () => {},
  ) {}

  async start(deviceId?: string): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        // The browser's own AEC/NS/AGC. Echo cancellation is what stops the
        // copilot from transcribing its own answers back off the speakers.
        // On macOS these compose with the OS mic mode (Voice Isolation),
        // which the user selects in Control Centre and which is strictly
        // better than anything available from inside the page.
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        // Ask for mono at the rate we actually want. The browser resamples
        // from the device's native rate (usually 48 kHz) with a real
        // anti-aliasing filter, so the worklet never has to.
        channelCount: 1,
        sampleRate: MIC_SAMPLE_RATE,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
    });
    try {
      await this.attach(stream, CHANNEL_MIC);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
  }

  get listening(): boolean {
    return this.taps.has(CHANNEL_MIC);
  }

  /** What the browser actually gave us, for diagnostics and warnings. */
  inputInfo(): { rate: number; label: string; settings: MediaTrackSettings } | null {
    const tap = this.taps.get(CHANNEL_MIC);
    const track = tap?.stream.getAudioTracks()[0];
    if (!tap || !track) return null;
    return {
      rate: tap.ctx.sampleRate,
      label: track.label,
      settings: track.getSettings(),
    };
  }

  static async inputDevices(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === "audioinput");
  }

  /**
   * Ask the user to share a browser tab (their Meet/Zoom tab) with audio,
   * captured as its own channel. Sharing again replaces the previous tab:
   * two live streams on one channel would interleave their chunks into
   * noise. Returns false if they cancel or the share has no audio track.
   */
  async addMeetingTab(): Promise<boolean> {
    if (!this.listening) return false;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true, // required by the picker; we ignore the track
        audio: true,
      });
    } catch {
      return false;
    }
    stream.getVideoTracks().forEach((t) => t.stop());
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    this.detach(CHANNEL_TAB);
    try {
      await this.attach(stream, CHANNEL_TAB);
      return true;
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
  }

  stop(): void {
    for (const channel of [...this.taps.keys()]) this.detach(channel);
  }

  /**
   * A context for one stream, preferably running at 16 kHz so the browser
   * resamples with its own filter. Firefox refuses to connect a stream to a
   * context running at a different rate from the device, so on any failure
   * this falls back to the default rate and the worklet resamples instead.
   */
  private async openGraph(
    stream: MediaStream,
  ): Promise<{ ctx: AudioContext; source: MediaStreamAudioSourceNode }> {
    const attempt = async (options?: AudioContextOptions) => {
      const ctx = new AudioContext(options);
      try {
        await ctx.audioWorklet.addModule("/capture-worklet.js");
        return { ctx, source: ctx.createMediaStreamSource(stream) };
      } catch (err) {
        void ctx.close();
        throw err;
      }
    };
    try {
      return await attempt({ sampleRate: MIC_SAMPLE_RATE });
    } catch {
      return await attempt();
    }
  }

  private async attach(stream: MediaStream, channel: AudioChannel): Promise<void> {
    const { ctx, source } = await this.openGraph(stream);
    // Tell the worklet the real context rate so it can resample itself if the
    // browser refused our 16 kHz request. Without this it would emit 48 kHz
    // audio labelled as 16 kHz — three times too fast, and unintelligible.
    const worklet = new AudioWorkletNode(ctx, "capture-processor", {
      processorOptions: { contextRate: ctx.sampleRate },
    });
    worklet.port.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.onChunk(channel, e.data);
      } else if (e.data?.warn) {
        console.warn("capture:", e.data.warn);
      }
    };
    source.connect(worklet);
    // Worklet output goes nowhere — we only tap it. But Chrome garbage
    // collects unconnected graphs, so route it through a muted gain node.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    worklet.connect(mute).connect(ctx.destination);

    // Safari suspends ("interrupts") audio for a phone call or another app
    // taking the device; resume rather than going silently deaf.
    ctx.onstatechange = () => {
      const state = ctx.state as string;
      if (state === "suspended" || state === "interrupted") void ctx.resume();
    };

    const tap: Tap = { stream, ctx, source, worklet };
    this.taps.set(channel, tap);

    // A track ends on its own when the device goes away or the user stops a
    // share from the browser's own controls. ("ended" does not fire for our
    // own track.stop(), so this never runs for stop() or a replaced tab.)
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => {
        if (this.taps.get(channel) !== tap) return;
        this.detach(channel);
        this.onEnded(channel);
      });
    }
  }

  private detach(channel: AudioChannel): void {
    const tap = this.taps.get(channel);
    if (!tap) return;
    this.taps.delete(channel);
    tap.worklet.port.onmessage = null;
    tap.source.disconnect();
    tap.worklet.disconnect();
    tap.stream.getTracks().forEach((t) => t.stop());
    void tap.ctx.close();
  }
}

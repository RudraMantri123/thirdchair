import { EventEmitter } from "node:events";
import type { TtsEvents } from "./tts.ts";
import { config } from "./config.ts";
import { TTS_SAMPLE_RATE } from "../shared/protocol.ts";
import { resamplePcm16 } from "./audio/resample.ts";

/** Sentences synthesized at once. More only buys rate-limit errors. */
const MAX_IN_FLIGHT = 2;
/** One sentence should never take this long; the turn has its own deadlines. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Turns a WAV byte stream that arrives in arbitrary pieces into mono Int16
 * PCM at the playback rate.
 *
 * Voxtral is asked for WAV rather than raw PCM because the documentation does
 * not state the raw format's sample encoding. A WAV header states it, so this
 * reads the header and converts whatever is declared (16-bit integer or
 * 32-bit float, any channel count, any rate) instead of guessing.
 */
export class WavStreamDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private header: {
    float: boolean;
    bits: number;
    channels: number;
    sampleRate: number;
  } | null = null;

  /** Feed bytes; returns the PCM they complete (possibly empty). */
  push(bytes: Buffer): Buffer {
    this.pending = this.pending.length
      ? Buffer.concat([this.pending, bytes])
      : bytes;
    if (!this.header && !this.readHeader()) return Buffer.alloc(0);
    const h = this.header!;

    const frameBytes = (h.bits / 8) * h.channels;
    const frames = Math.floor(this.pending.length / frameBytes);
    if (frames === 0) return Buffer.alloc(0);
    const body = this.pending.subarray(0, frames * frameBytes);
    this.pending = this.pending.subarray(frames * frameBytes);

    let pcm: Int16Array = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < h.channels; c++) {
        const at = i * frameBytes + c * (h.bits / 8);
        if (h.float) {
          const v = Math.max(-1, Math.min(1, body.readFloatLE(at)));
          sum += v < 0 ? v * 32768 : v * 32767;
        } else {
          sum += body.readInt16LE(at);
        }
      }
      pcm[i] = Math.round(sum / h.channels);
    }
    if (h.sampleRate !== TTS_SAMPLE_RATE) {
      pcm = resamplePcm16(pcm, h.sampleRate, TTS_SAMPLE_RATE);
    }
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }

  /** Consume the RIFF header once enough of it has arrived. */
  private readHeader(): boolean {
    const buf = this.pending;
    if (buf.length < 12) return false;
    if (buf.toString("ascii", 0, 4) !== "RIFF") {
      throw new Error("audio stream is not WAV");
    }
    let offset = 12;
    let fmt: WavStreamDecoder["header"] = null;
    while (offset + 8 <= buf.length) {
      const id = buf.toString("ascii", offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === "fmt ") {
        if (offset + 24 > buf.length) return false;
        const tag = buf.readUInt16LE(offset + 8);
        const bits = buf.readUInt16LE(offset + 22);
        // 0xFFFE is WAVE_FORMAT_EXTENSIBLE: the real tag sits in the
        // sub-format, but 32 bits there means float in practice.
        const float = tag === 3 || (tag === 0xfffe && bits === 32);
        fmt = {
          float,
          bits,
          channels: buf.readUInt16LE(offset + 10) || 1,
          sampleRate: buf.readUInt32LE(offset + 12),
        };
      } else if (id === "data") {
        if (!fmt) throw new Error("WAV data arrived before its format");
        if (!(fmt.float && fmt.bits === 32) && !(!fmt.float && fmt.bits === 16)) {
          throw new Error(`unsupported WAV encoding: ${fmt.bits}-bit`);
        }
        if (!fmt.sampleRate) throw new Error("WAV has no sample rate");
        this.header = fmt;
        // A streamed header cannot know the final length, so the data size
        // is ignored and everything after it is treated as samples.
        this.pending = buf.subarray(offset + 8);
        return true;
      }
      offset += 8 + size + (size % 2);
    }
    return false;
  }
}

interface Job {
  text: string;
  started: boolean;
  finished: boolean;
  /** PCM produced while an earlier sentence was still playing out. */
  held: Buffer[];
  ctrl: AbortController;
}

/**
 * One spoken answer through Mistral's Voxtral text-to-speech API, emitting
 * the same 24 kHz Int16 PCM stream as the other speakers.
 *
 * The API takes a whole text per request, so each sentence is its own
 * request. Up to two run at once: the second sentence is synthesized while
 * the first is still streaming, and its audio is held back until the first
 * has finished, so sentences are never heard out of order.
 */
export class VoxtralTtsSpeaker extends EventEmitter<TtsEvents> {
  private jobs: Job[] = [];
  private ended = false;
  private aborted = false;
  private failed = false;

  async speak(sentence: string): Promise<void> {
    if (this.aborted || this.failed) return;
    const text = sentence.trim();
    if (!text) return;
    this.jobs.push({
      text,
      started: false,
      finished: false,
      held: [],
      ctrl: new AbortController(),
    });
    this.pump();
  }

  /** No more text is coming; "done" fires once queued audio has been sent. */
  async end(): Promise<void> {
    this.ended = true;
    this.pump();
  }

  /** Barge-in: cancel every request and discard audio not yet emitted. */
  abort(): void {
    this.aborted = true;
    this.removeAllListeners("audio");
    for (const job of this.jobs) job.ctrl.abort();
    this.jobs = [];
  }

  private pump(): void {
    if (this.aborted || this.failed) return;
    // Sentences that have fully streamed leave from the front, in order.
    while (this.jobs.length > 0 && this.jobs[0].finished) {
      this.jobs.shift();
      const next = this.jobs[0];
      if (next) {
        for (const pcm of next.held) this.emit("audio", pcm);
        next.held = [];
      }
    }
    for (const job of this.jobs.slice(0, MAX_IN_FLIGHT)) {
      if (!job.started) {
        job.started = true;
        void this.run(job);
      }
    }
    if (this.ended && this.jobs.length === 0) this.emit("done");
  }

  private fail(message: string): void {
    if (this.aborted || this.failed) return;
    this.failed = true;
    for (const job of this.jobs) job.ctrl.abort();
    this.jobs = [];
    this.emit("error", `Voxtral: ${message}`);
  }

  private async run(job: Job): Promise<void> {
    const timeout = setTimeout(() => job.ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${config.mistralApiBase}/v1/audio/speech`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.mistralApiKey}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          model: config.voxtralModel,
          input: job.text,
          voice_id: config.voxtralVoiceId,
          response_format: "wav",
          stream: true,
        }),
        signal: job.ctrl.signal,
      });
      if (!res.ok || !res.body) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
      }

      const wav = new WavStreamDecoder();
      const text = new TextDecoder();
      let buffered = "";
      const onLine = (line: string) => {
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        let msg: { audio_data?: string; message?: string; error?: unknown };
        try {
          msg = JSON.parse(payload);
        } catch {
          return;
        }
        if (msg.error) {
          throw new Error(
            typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error),
          );
        }
        if (!msg.audio_data) return;
        const pcm = wav.push(Buffer.from(msg.audio_data, "base64"));
        if (pcm.length === 0 || this.aborted || this.failed) return;
        if (this.jobs[0] === job) this.emit("audio", pcm);
        else job.held.push(pcm);
      };

      for await (const chunk of res.body) {
        buffered += text.decode(chunk as Uint8Array, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf("\n")) !== -1) {
          onLine(buffered.slice(0, nl).replace(/\r$/, ""));
          buffered = buffered.slice(nl + 1);
        }
      }
      onLine(buffered);

      job.finished = true;
      this.pump();
    } catch (err) {
      if (this.aborted || this.failed) return;
      this.fail(
        job.ctrl.signal.aborted
          ? `no complete audio within ${REQUEST_TIMEOUT_MS} ms`
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}

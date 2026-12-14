import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AdaptiveVad } from "../server/audio/vad.ts";
import { CrossChannelMonitor, frameLevel } from "../server/audio/crosschannel.ts";
import { asInt16 } from "../server/audio/ring.ts";

// ---- browser capture worklet -------------------------------------------------

type Processor = {
  port: { onmsg?: (m: unknown) => void };
  process(inputs: Float32Array[][]): boolean;
};

/** Load the real web/public/capture-worklet.js with the audio-thread globals stubbed. */
function loadWorklet(): new (opts: unknown) => Processor {
  const src = readFileSync(new URL("../web/public/capture-worklet.js", import.meta.url), "utf8");
  let ctor: (new (opts: unknown) => Processor) | undefined;
  class Base {
    port: { onmsg?: (m: unknown) => void; postMessage: (m: unknown) => void };
    constructor() {
      this.port = { postMessage: (m: unknown) => this.port.onmsg?.(m) };
    }
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", src)(
    Base,
    (_name: string, c: new (opts: unknown) => Processor) => (ctor = c),
    48000,
  );
  assert.ok(ctor);
  return ctor;
}
const Worklet = loadWorklet();

/** Run `seconds` of `signal` through the worklet at a device rate; 16 kHz Int16 out. */
function capture(rate: number, signal: (t: number) => number, seconds = 4): Int16Array {
  const p = new Worklet({ processorOptions: { contextRate: rate } });
  const out: number[] = [];
  p.port.onmsg = (m) => {
    if (m instanceof ArrayBuffer) out.push(...new Int16Array(m));
  };
  const total = Math.round(rate * seconds);
  for (let i = 0; i < total; i += 128) {
    const block = new Float32Array(Math.min(128, total - i));
    for (let j = 0; j < block.length; j++) block[j] = signal((i + j) / rate);
    p.process([[block]]);
  }
  return Int16Array.from(out);
}

/** Amplitude (0..1) of frequency `f` in a 16 kHz signal, skipping filter warm-up. */
function amplitude(x: Int16Array, f: number): number {
  const a = x.subarray(1600);
  let re = 0;
  let im = 0;
  for (let n = 0; n < a.length; n++) {
    const w = (2 * Math.PI * f * n) / 16000;
    re += a[n] * Math.cos(w);
    im -= a[n] * Math.sin(w);
  }
  return (2 * Math.hypot(re, im)) / a.length / 32767;
}

/** Signal-to-noise-and-distortion of a pure tone, in dB. */
function sinad(x: Int16Array, f: number): number {
  const a = x.subarray(1600);
  const amp = amplitude(x, f);
  let power = 0;
  for (const v of a) power += (v / 32767) ** 2;
  power /= a.length;
  const signal = (amp * amp) / 2;
  return 10 * Math.log10(signal / Math.max(power - signal, 1e-12));
}

const tone = (f: number) => (t: number) => 0.5 * Math.sin(2 * Math.PI * f * t);

for (const rate of [16000, 22050, 24000, 44100, 48000, 96000, 192000]) {
  test(`capture at ${rate} Hz yields clean 16 kHz audio`, () => {
    const out = capture(rate, tone(1000));
    // 4 s at 16 kHz, less at most one 2048-sample chunk still being filled.
    assert.ok(out.length > 64000 - 2048 && out.length <= 64000, `got ${out.length} samples`);
    assert.ok(Math.abs(amplitude(out, 1000) - 0.5) < 0.01, "1 kHz passes at full level");
    assert.ok(sinad(out, 1000) > 70, `SINAD ${sinad(out, 1000).toFixed(1)} dB`);
  });
}

for (const rate of [44100, 48000, 96000, 192000]) {
  test(`capture at ${rate} Hz does not fold 10 kHz into the speech band`, () => {
    // A 10 kHz tone is above the 8 kHz output Nyquist; unfiltered it would
    // reappear at 6 kHz.
    const out = capture(rate, tone(10000));
    assert.ok(amplitude(out, 6000) < 0.001, `alias ${amplitude(out, 6000).toFixed(4)}`);
  });
}

// ---- voice-activity detector ----------------------------------------------------

/** Per-frame levels for fluent speech: syllable-rate loudness, no silent gaps. */
function fluentSpeech(frames: number): number[] {
  return Array.from({ length: frames }, (_, i) => 1500 + 1000 * Math.sin(i * 1.3));
}

test("fluent speech with no pauses stays one utterance", () => {
  const vad = new AdaptiveVad();
  for (let i = 0; i < 40; i++) vad.push(60); // room noise
  const decisions = fluentSpeech(150).map((l) => vad.push(l));
  // Before the fix the floor climbed to speech level after ~5 s and the rest
  // of the sentence was classified as silence and discarded.
  assert.ok(decisions.every(Boolean), `${decisions.filter((d) => !d).length} frames lost`);
});

test("a noise source that starts mid-sentence is learned eventually", () => {
  const vad = new AdaptiveVad();
  for (let i = 0; i < 40; i++) vad.push(60);
  for (const l of fluentSpeech(10)) vad.push(l);
  // A fan switches on and never stops. The frozen floor is released after
  // ~30 s, after which the fan becomes background.
  const fan = Array.from({ length: 400 }, () => vad.push(2000 + Math.random() * 40));
  assert.equal(fan.slice(-50).some(Boolean), false, "still treating the fan as speech");
  assert.ok(vad.noiseFloor > 1500, `floor ${vad.noiseFloor.toFixed(0)}`);
});

test("speech after a long utterance is still detected", () => {
  const vad = new AdaptiveVad();
  for (let i = 0; i < 40; i++) vad.push(60);
  for (const l of fluentSpeech(60)) vad.push(l);
  for (let i = 0; i < 20; i++) assert.equal(vad.push(60), false, "pause after speech");
  assert.equal(vad.push(2500), true, "next sentence starts");
});

// ---- cross-channel bleed --------------------------------------------------------

/** Loudness envelope of someone talking: bursts and gaps, never repeating exactly. */
function talker(frames: number, seed: number): number[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: frames }, () => (rnd() < 0.35 ? 40 : 800 + 2500 * rnd()));
}

test("room audio coming back through the mic is reported as bleed", () => {
  const mon = new CrossChannelMonitor();
  const room = talker(120, 7);
  let bleeding = false;
  for (let i = 0; i < room.length; i++) {
    mon.observe("tab", room[i]);
    // The mic hears the speakers a frame later, quieter, over its own floor.
    mon.observe("mic", 30 + 0.3 * (room[i - 1] ?? 40));
    bleeding ||= mon.evaluate().bleeding;
  }
  assert.ok(bleeding);
});

test("two people genuinely talking at once is overlap, not bleed", () => {
  const mon = new CrossChannelMonitor();
  const room = talker(120, 7);
  const me = talker(120, 99);
  let bleeding = false;
  let overlap = false;
  for (let i = 0; i < room.length; i++) {
    mon.observe("tab", room[i]);
    mon.observe("mic", me[i]);
    const s = mon.evaluate();
    bleeding ||= s.bleeding;
    overlap ||= s.doubleTalk;
  }
  assert.equal(bleeding, false);
  assert.ok(overlap);
});

test("frame level is the RMS of the Int16 samples", () => {
  const pcm = Buffer.alloc(8);
  [3000, -3000, 3000, -3000].forEach((v, i) => pcm.writeInt16LE(v, i * 2));
  assert.equal(frameLevel(pcm), 3000);
  assert.equal(frameLevel(Buffer.alloc(0)), 0);
});

// ---- sample alignment -----------------------------------------------------------

test("samples after a one-byte channel header are read correctly", () => {
  const frame = Buffer.alloc(1 + 6);
  frame[0] = 1; // channel byte: samples start at an odd offset
  [100, -200, 32767].forEach((v, i) => frame.writeInt16LE(v, 1 + i * 2));
  assert.deepEqual([...asInt16(frame.subarray(1))], [100, -200, 32767]);
  const even = Buffer.alloc(4);
  even.writeInt16LE(-5, 0);
  even.writeInt16LE(7, 2);
  assert.deepEqual([...asInt16(even)], [-5, 7]);
});

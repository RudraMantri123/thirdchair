// Runs on the audio thread. Converts float input to 16 kHz mono Int16 and
// posts ~128 ms chunks to the main thread for the websocket.
//
// Preferred path: the page creates the AudioContext at 16 kHz, so the browser
// has already resampled from the device's native rate (48 kHz on most Macs)
// using its own high-quality resampler, and this processor only casts to
// Int16. Chrome honours the request; Safari and Firefox historically do not.
//
// Fallback path: when the context is running at some other rate, we resample
// here — with a windowed-sinc lowpass BEFORE decimating. Filtering is the
// whole point. An earlier version used bare linear interpolation, which folds
// everything above 8 kHz back into the speech band (a 10 kHz tone reappeared
// at 6 kHz with half its amplitude). Never decimate without a lowpass.
//
// The filter is evaluated at the exact fractional input position of each
// output sample (a polyphase table), not at the nearest input sample. Snapping
// to the nearest sample is exact only for whole-number ratios (48 kHz -> 16
// kHz); at 44.1 kHz it jitters every sample by up to half an input period,
// which measured a 28 dB signal-to-distortion ratio against 98 dB at 48 kHz.
const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 2048; // 128 ms at 16 kHz
const PHASES = 512; // fractional positions in the table

/**
 * Taps each side of the output position. The filter must span a fixed number
 * of OUTPUT periods to keep its stopband, so it grows with the ratio: 31 at
 * 48 kHz, 124 at 192 kHz. A fixed length let a 10 kHz tone through at 192 kHz
 * at a sixth of its amplitude.
 */
function halfWidth(ratio) {
  return Math.ceil(10.4 * Math.max(ratio, 3));
}

function sincWindow(d, cutoff, half) {
  // Windowed sinc at continuous distance d (input samples) from the output.
  const span = half + 1;
  if (Math.abs(d) >= span) return 0;
  const sinc =
    d === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * d) / (Math.PI * d);
  const x = (Math.PI * d) / span; // Blackman over [-span, span]
  return sinc * (0.42 + 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x));
}

/** table[p * taps + k]: weight of input offset (k - half) at fraction p / PHASES. */
function buildPolyphase(ratio, half) {
  const taps = 2 * half + 2; // offsets -half .. half+1 cover any fraction
  // Cutoff just under the output Nyquist, expressed against the input rate;
  // never above the input's own Nyquist when the context runs below 16 kHz.
  const cutoff = Math.min(0.45 / ratio, 0.45);
  const table = new Float32Array((PHASES + 1) * taps);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const w = sincWindow(k - half - frac, cutoff, half);
      table[p * taps + k] = w;
      sum += w;
    }
    for (let k = 0; k < taps; k++) table[p * taps + k] /= sum;
  }
  return table;
}

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const contextRate = (options?.processorOptions?.contextRate) || sampleRate;
    this.ratio = contextRate / TARGET_RATE;
    this.needsResample = Math.abs(this.ratio - 1) > 0.001;
    this.half = halfWidth(this.ratio);
    this.taps = 2 * this.half + 2;
    this.table = this.needsResample ? buildPolyphase(this.ratio, this.half) : null;
    // History for the filter, so chunk boundaries don't click. It must reach
    // back 2 * half + 1 samples: the read position can carry over to just
    // before the next block, and the filter looks half further back again.
    this.history = new Float32Array(2 * this.half + 2);
    this.readPos = 0;
    this.out = new Int16Array(CHUNK_SAMPLES);
    this.outPos = 0;
    if (this.needsResample) {
      this.port.postMessage({
        warn: `context running at ${contextRate} Hz; resampling in the worklet`,
      });
    }
  }

  emit(sample) {
    const s = Math.max(-1, Math.min(1, sample));
    this.out[this.outPos++] = s * 0x7fff;
    if (this.outPos === CHUNK_SAMPLES) {
      this.port.postMessage(this.out.buffer, [this.out.buffer]);
      this.out = new Int16Array(CHUNK_SAMPLES);
      this.outPos = 0;
    }
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    if (!this.needsResample) {
      for (let i = 0; i < channel.length; i++) this.emit(channel[i]);
      return true;
    }

    // Concatenate the filter history with this block so taps that straddle
    // the boundary see real samples rather than zeros.
    const buf = new Float32Array(this.history.length + channel.length);
    buf.set(this.history, 0);
    buf.set(channel, this.history.length);

    // Output positions land at readPos, readPos+ratio, ... within `channel`,
    // offset by the history we prepended.
    const h = this.history.length;
    const { half, taps, table } = this;
    while (this.readPos + half + 1 < channel.length) {
      const base = Math.floor(this.readPos);
      const phase = Math.round((this.readPos - base) * PHASES);
      const row = phase * taps;
      const start = h + base - half;
      let acc = 0;
      for (let k = 0; k < taps; k++) acc += buf[start + k] * table[row + k];
      this.emit(acc);
      this.readPos += this.ratio;
    }
    this.readPos -= channel.length;

    this.history = buf.slice(buf.length - h);
    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);

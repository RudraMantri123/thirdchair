/**
 * Checks the Voxtral speaker against a local mock of Mistral's speech
 * endpoint, so it runs with no key and no network:
 *
 *   npx tsx scripts/voxtral-tts-test.ts
 *
 * Covered: 16-bit and 32-bit-float WAV streams cut at awkward byte
 * boundaries, sentence order when the second sentence finishes first,
 * an HTTP error, and barge-in.
 */
import { createServer } from "node:http";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

type Mode = "ok" | "unauthorized";
let mode: Mode = "ok";
const seen: { input: string; auth: string | undefined; body: Record<string, unknown> }[] = [];

/** A recognisable ramp per sentence: the value encodes sentence and position. */
function samples(sentence: number, n = 500): Int16Array {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = sentence * 1000 + i;
  return out;
}

function wav(pcm: Int16Array, float: boolean): Buffer {
  const bytes = float ? 4 : 2;
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(0xffffffff, 4); // streamed: length unknown
  head.write("WAVEfmt ", 8, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(float ? 3 : 1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24000, 24);
  head.writeUInt32LE(24000 * bytes, 28);
  head.writeUInt16LE(bytes, 32);
  head.writeUInt16LE(bytes * 8, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(0xffffffff, 40);
  const body = Buffer.alloc(pcm.length * bytes);
  for (let i = 0; i < pcm.length; i++) {
    if (float) body.writeFloatLE(pcm[i] / 32768, i * 4);
    else body.writeInt16LE(pcm[i], i * 2);
  }
  return Buffer.concat([head, body]);
}

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const body = JSON.parse(raw) as Record<string, unknown>;
    const input = String(body.input);
    seen.push({ input, auth: req.headers.authorization, body });
    if (mode === "unauthorized") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"message":"Unauthorized"}');
      return;
    }
    const n = Number(input.match(/\d+/)?.[0] ?? 0);
    const file = wav(samples(n), input.includes("float"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // "slow" sentences start late, so a later sentence can overtake them.
    if (input.includes("slow")) await new Promise((r) => setTimeout(r, 150));
    // 37-byte pieces split the header, and every sample, across events.
    for (let at = 0; at < file.length; at += 37) {
      const piece = file.subarray(at, at + 37).toString("base64");
      res.write(
        `event: speech.audio.delta\ndata: ${JSON.stringify({ type: "speech.audio.delta", audio_data: piece })}\n\n`,
      );
    }
    res.end(`event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{}}\n\n`);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.MISTRAL_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.MISTRAL_API_KEY = "test-key";
process.env.THIRDCHAIR_TTS = "voxtral";

const { VoxtralTtsSpeaker } = await import("../server/tts-voxtral.ts");

function collect(sentences: string[]) {
  return new Promise<{ pcm: Int16Array; errors: string[] }>((resolve) => {
    const tts = new VoxtralTtsSpeaker();
    const chunks: Buffer[] = [];
    const errors: string[] = [];
    const finish = () => {
      const all = Buffer.concat(chunks);
      resolve({
        pcm: new Int16Array(all.buffer, all.byteOffset, all.length / 2),
        errors,
      });
    };
    tts.on("audio", (pcm) => chunks.push(Buffer.from(pcm)));
    tts.on("error", (m) => {
      errors.push(m);
      finish();
    });
    tts.on("done", finish);
    for (const s of sentences) void tts.speak(s);
    void tts.end();
  });
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

await check("16-bit WAV split mid-header and mid-sample decodes exactly", async () => {
  const { pcm, errors } = await collect(["sentence 1"]);
  assert.deepEqual(errors, []);
  assert.deepEqual(Array.from(pcm), Array.from(samples(1)));
});

await check("32-bit float WAV converts to the same 16-bit samples (±1)", async () => {
  const { pcm, errors } = await collect(["float sentence 2"]);
  assert.deepEqual(errors, []);
  const want = samples(2);
  assert.equal(pcm.length, want.length);
  for (let i = 0; i < want.length; i++) assert.ok(Math.abs(pcm[i] - want[i]) <= 1);
});

await check("a fast second sentence waits for a slow first one", async () => {
  const { pcm, errors } = await collect(["slow sentence 3", "sentence 4", "sentence 5"]);
  assert.deepEqual(errors, []);
  assert.deepEqual(Array.from(pcm), [
    ...samples(3),
    ...samples(4),
    ...samples(5),
  ]);
});

await check("request carries the key, model, voice and streaming WAV", async () => {
  const last = seen[seen.length - 1];
  assert.equal(last.auth, "Bearer test-key");
  assert.equal(last.body.model, "voxtral-mini-tts-2603");
  assert.equal(last.body.voice_id, "en_paul_neutral");
  assert.equal(last.body.response_format, "wav");
  assert.equal(last.body.stream, true);
});

await check("an HTTP error surfaces once, without the key", async () => {
  mode = "unauthorized";
  const { pcm, errors } = await collect(["sentence 6", "sentence 7"]);
  mode = "ok";
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Voxtral: HTTP 401/);
  assert.ok(!errors[0].includes("test-key"));
  assert.equal(pcm.length, 0);
});

await check("abort stops audio and never reports done or error", async () => {
  const tts = new VoxtralTtsSpeaker();
  let events = 0;
  tts.on("audio", () => events++);
  tts.on("done", () => events++);
  tts.on("error", () => events++);
  void tts.speak("slow sentence 8");
  void tts.end();
  tts.abort();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(events, 0);
});

server.close();
console.log(`${passed} checks passed`);

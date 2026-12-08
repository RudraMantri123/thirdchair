/**
 * Time-to-first-audio for each speech engine that is configured, on the same
 * sentences:
 *
 *   npx tsx scripts/tts-latency-eval.ts            # every engine with a key
 *   npx tsx scripts/tts-latency-eval.ts voxtral    # one engine
 *
 * Measures what a listener waits for: from handing a sentence to the engine
 * to its first PCM chunk, plus the time for the whole sentence. A fresh
 * speaker per sentence, so connection setup is included, as it is in a turn.
 * Engines without a key are skipped and reported as skipped, never estimated.
 */
import { config } from "../server/config.ts";
import { TtsSpeaker } from "../server/tts.ts";
import { VoxtralTtsSpeaker } from "../server/tts-voxtral.ts";
import { LocalTtsSpeaker, prewarmLocalSpeech } from "../server/tts-local.ts";
import { TTS_SAMPLE_RATE } from "../shared/protocol.ts";

const SENTENCES = [
  "We agreed to keep pricing at forty dollars a seat.",
  "The launch moved to the second week of March.",
  "Priya owns the migration and will report on Friday.",
  "Nobody objected to dropping the legacy export.",
  "The open question is who signs off on the security review.",
  "Three customers asked for single sign-on this quarter.",
  "The budget for contractors was cut by a fifth.",
  "We will revisit the hiring plan after the board meeting.",
];

const engines = {
  elevenlabs: {
    ready: () => Boolean(config.elevenLabsApiKey),
    missing: "ELEVENLABS_API_KEY",
    make: () => new TtsSpeaker(),
  },
  voxtral: {
    ready: () => Boolean(config.mistralApiKey),
    missing: "MISTRAL_API_KEY",
    make: () => new VoxtralTtsSpeaker(),
  },
  local: {
    ready: () => true,
    missing: "",
    make: () => new LocalTtsSpeaker(),
  },
};
type Name = keyof typeof engines;

interface Sample {
  firstMs: number;
  totalMs: number;
  audioMs: number;
}

function once(name: Name, sentence: string): Promise<Sample> {
  return new Promise((resolve, reject) => {
    const tts = engines[name].make();
    const t0 = performance.now();
    let first = 0;
    let bytes = 0;
    const guard = setTimeout(() => {
      tts.abort();
      reject(new Error("no complete audio within 30 s"));
    }, 30_000);
    tts.on("audio", (pcm) => {
      if (!first) first = performance.now();
      bytes += pcm.length;
    });
    tts.on("error", (m) => {
      clearTimeout(guard);
      tts.abort();
      reject(new Error(m));
    });
    tts.on("done", () => {
      clearTimeout(guard);
      if (!first) return reject(new Error("finished with no audio"));
      resolve({
        firstMs: first - t0,
        totalMs: performance.now() - t0,
        audioMs: (bytes / 2 / TTS_SAMPLE_RATE) * 1000,
      });
    });
    void tts.speak(sentence);
    void tts.end();
  });
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

const wanted = process.argv.slice(2) as Name[];
const names = (wanted.length ? wanted : (Object.keys(engines) as Name[])).filter(
  (n) => n in engines,
);

console.log(`${SENTENCES.length} sentences per engine, one request at a time\n`);
console.log("engine      | first audio p50 / p95 (ms) | whole sentence p50 (ms) | audio p50 (ms)");
console.log("------------|----------------------------|-------------------------|---------------");
for (const name of names) {
  if (!engines[name].ready()) {
    console.log(`${name.padEnd(11)} | skipped: ${engines[name].missing} is not set`);
    continue;
  }
  if (name === "local") await prewarmLocalSpeech();
  const runs: Sample[] = [];
  let failure = "";
  // One unmeasured call first, so DNS and TLS setup are not counted once.
  await once(name, "Ready.").catch(() => {});
  for (const sentence of SENTENCES) {
    try {
      runs.push(await once(name, sentence));
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      break;
    }
  }
  if (failure) {
    console.log(`${name.padEnd(11)} | failed after ${runs.length} sentences: ${failure}`);
    continue;
  }
  const first = runs.map((r) => r.firstMs);
  const r = (v: number) => String(Math.round(v));
  console.log(
    `${name.padEnd(11)} | ${`${r(pct(first, 50))} / ${r(pct(first, 95))}`.padEnd(26)} | ` +
      `${r(pct(runs.map((x) => x.totalMs), 50)).padEnd(23)} | ${r(pct(runs.map((x) => x.audioMs), 50))}`,
  );
}
process.exit(0);

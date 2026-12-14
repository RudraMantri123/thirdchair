/**
 * The audio path through a real server process: frame validation, the
 * message-size cap, and the speakers-instead-of-headphones warning.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const PORT = 18000 + Math.floor(Math.random() * 2000);
const URL_WS = `ws://127.0.0.1:${PORT}/ws`;
let server: ChildProcess;

before(async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  server = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      THIRDCHAIR_VOICE: "local",
      THIRDCHAIR_TTS: "local",
      // Nothing listens here: transcription attempts fail fast and harmlessly.
      WHISPER_URL: "http://127.0.0.1:1",
      THIRDCHAIR_LATENCY_LOG: "",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("server did not start");
});

after(() => {
  server.kill();
});

function open(): Promise<{ ws: WebSocket; messages: { type: string; message?: string }[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_WS);
    const messages: { type: string; message?: string }[] = [];
    ws.on("message", (data, binary) => {
      if (!binary) messages.push(JSON.parse(data.toString()));
    });
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
  });
}

/** One 128 ms frame on a channel, noise scaled to a target RMS. */
function frame(channel: number, level: number): Buffer {
  const out = Buffer.alloc(1 + 2048 * 2);
  out[0] = channel;
  for (let i = 0; i < 2048; i++) {
    // Square-ish wave: RMS equals |level| exactly.
    out.writeInt16LE(Math.round(i % 2 ? level : -level), 1 + i * 2);
  }
  return out;
}

function talker(frames: number, seed: number): number[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: frames }, () => (rnd() < 0.35 ? 40 : 800 + 2500 * rnd()));
}

const settle = () => new Promise((r) => setTimeout(r, 300));

test("a message over the size cap closes the connection", async () => {
  const { ws } = await open();
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  ws.send(Buffer.alloc(300 * 1024));
  assert.equal(await closed, 1009); // "message too big"
});

test("malformed audio frames are ignored, not fatal", async () => {
  const { ws, messages } = await open();
  ws.send(JSON.stringify({ type: "start" }));
  ws.send(Buffer.from([0])); // header only
  ws.send(Buffer.from([0, 1, 2, 3])); // half a sample
  ws.send(Buffer.from([9, 0, 0])); // unknown channel
  ws.send(frame(0, 100));
  await settle();
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(messages.some((m) => m.type === "error" && /malformed/i.test(m.message ?? "")), false);
  ws.close();
});

test("room audio leaking into the mic is reported once", async () => {
  const { ws, messages } = await open();
  ws.send(JSON.stringify({ type: "start" }));
  const room = talker(120, 7);
  for (let i = 0; i < room.length; i++) {
    ws.send(frame(1, room[i]));
    ws.send(frame(0, 30 + 0.3 * (room[i - 1] ?? 40)));
  }
  await settle();
  const warnings = messages.filter((m) => m.type === "degraded" && /leaking/.test(m.message ?? ""));
  assert.equal(warnings.length, 1);
  ws.close();
});

test("independent speakers on mic and tab raise no bleed warning", async () => {
  const { ws, messages } = await open();
  ws.send(JSON.stringify({ type: "start" }));
  const room = talker(120, 7);
  const me = talker(120, 99);
  for (let i = 0; i < room.length; i++) {
    ws.send(frame(1, room[i]));
    ws.send(frame(0, me[i]));
  }
  await settle();
  assert.equal(messages.some((m) => m.type === "degraded" && /leaking/.test(m.message ?? "")), false);
  ws.close();
});

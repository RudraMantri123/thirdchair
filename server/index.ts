import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { config, brainLabel, voiceLabel, configProblems } from "./config.ts";
import { Session } from "./session.ts";
import { isLoopback, originAllowed } from "./origin.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const webDist = join(here, "..", "web", "dist");

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

// In production (`npm run build && npm start`) the server also serves the
// built web client. In dev, Vite serves the client and proxies /ws here.
const server = createServer(async (req, res) => {
  // Process memory, for scripts/memory-report.ts. Numbers only, no content.
  if (req.url === "/debug/memory") {
    if (!isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403).end("Local only.");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ pid: process.pid, ...process.memoryUsage() }));
    return;
  }
  const path = normalize(req.url?.split("?")[0] ?? "/").replace(/^(\.\.[/\\])+/, "");
  const file = path === "/" ? "index.html" : path.slice(1);
  try {
    const body = await readFile(join(webDist, file));
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("Not found. In dev, use the Vite URL instead.");
  }
});

const wss = new WebSocketServer({
  server,
  path: "/ws",
  // Audio frames are ~4 kB (128 ms of 16 kHz PCM) and control messages are
  // short JSON. The library default is 100 MiB, which would let any client
  // make the server allocate and scan that much per message.
  maxPayload: 256 * 1024,
  verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) =>
    originAllowed(origin, req.headers.host, config.allowedOrigins),
});

// Heartbeat: ping every 30 s, drop connections that never pong, so dead
// sessions release their STT streams instead of leaking.
const alive = new WeakMap<import("ws").WebSocket, boolean>();
wss.on("connection", (ws, req) => {
  // A protocol error from one client (an oversized or malformed frame) is
  // emitted here. Unhandled, it would throw and take down every session on
  // the server; handled, the library closes just that connection.
  ws.on("error", (err) => console.warn(`  client socket error: ${err.message}`));
  alive.set(ws, true);
  ws.on("pong", () => alive.set(ws, true));
  // The browser sends an id it keeps for the tab, so a reconnect can pick
  // its meeting back up.
  const resume = new URL(req.url ?? "/", "http://local").searchParams.get("session");
  new Session(ws, resume);
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (alive.get(ws) === false) {
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
}, 30000).unref();

server.listen(config.port, config.host, () => {
  console.log(`ThirdChair server on http://${config.host}:${config.port}`);
  console.log(`  wake phrase: "${config.wakePhrase}"`);
  console.log(`  brain: ${brainLabel()}`);
  console.log(`  voice: ${voiceLabel()}`);
  for (const problem of configProblems()) console.warn(`  ⚠ ${problem}`);
});

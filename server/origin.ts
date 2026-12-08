/**
 * Which browser pages may open the websocket.
 *
 * A websocket is not covered by the browser's same-origin policy: without
 * this check any web page open on this machine could connect to the local
 * server and ask questions on the owner's API keys. Pages served from this
 * machine are allowed, plus any origin listed in THIRDCHAIR_ALLOWED_ORIGINS.
 * A request with no Origin header is not a browser (the replay and eval
 * scripts), and is allowed because the server only listens on loopback by
 * default.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  extra: readonly string[] = [],
): boolean {
  if (!origin) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (LOCAL_HOSTS.has(url.hostname)) return true;
  // Served by this server under another name (HOST set to a LAN address).
  if (host && url.host === host) return true;
  return extra.includes(origin);
}

export function isLoopback(address: string | undefined): boolean {
  return (
    address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
  );
}

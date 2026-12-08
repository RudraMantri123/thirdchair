import { test } from "node:test";
import assert from "node:assert/strict";
import { originAllowed, isLoopback } from "../server/origin.ts";
import { ResumeRegistry } from "../server/memory/registry.ts";
import { echoWords, looksLikeEcho } from "../server/memory/text.ts";

test("pages served from this machine may connect", () => {
  assert.ok(originAllowed("http://localhost:5173", "127.0.0.1:8787"));
  assert.ok(originAllowed("http://127.0.0.1:8787", "127.0.0.1:8787"));
  assert.ok(originAllowed(undefined, "127.0.0.1:8787"), "non-browser client");
});

test("other websites may not connect", () => {
  assert.equal(originAllowed("https://evil.example", "127.0.0.1:8787"), false);
  assert.equal(originAllowed("http://localhost.evil.example", "127.0.0.1:8787"), false);
  assert.equal(originAllowed("not a url", "127.0.0.1:8787"), false);
});

test("an origin can be allowed explicitly, or by serving it", () => {
  assert.ok(originAllowed("https://notes.example", "x", ["https://notes.example"]));
  assert.ok(originAllowed("http://192.168.1.20:8787", "192.168.1.20:8787"));
});

test("loopback addresses are recognised", () => {
  assert.ok(isLoopback("127.0.0.1") && isLoopback("::1") && isLoopback("::ffff:127.0.0.1"));
  assert.equal(isLoopback("192.168.1.20"), false);
});

test("parked memory is claimed once, by the same id", () => {
  const reg = new ResumeRegistry<string>(60_000);
  reg.park("tab-12345678", "meeting");
  assert.equal(reg.claim("tab-00000000"), undefined);
  assert.equal(reg.claim("tab-12345678"), "meeting");
  assert.equal(reg.claim("tab-12345678"), undefined);
});

test("parked memory expires", async () => {
  const reg = new ResumeRegistry<string>(20);
  reg.park("tab-12345678", "meeting");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reg.claim("tab-12345678"), undefined);
  assert.equal(reg.size, 0);
});

test("client-supplied ids must be plain tokens", () => {
  assert.ok(ResumeRegistry.validId("3f2b8c1e-aaaa-bbbb-cccc-1234567890ab"));
  for (const bad of [null, undefined, "", "short", "../../etc/passwd", "a".repeat(65)]) {
    assert.equal(ResumeRegistry.validId(bad), false);
  }
});

test("the copilot's own words coming back are echo", () => {
  const said = new Set(echoWords("We agreed to keep pricing at forty dollars a seat."));
  assert.ok(looksLikeEcho("we agreed to keep pricing at forty dollars a seat", said));
  assert.ok(looksLikeEcho("We agreed to keep pricing at 40 dollars a seat", said));
});

test("a person talking over the copilot is not echo", () => {
  const said = new Set(echoWords("We agreed to keep pricing at forty dollars a seat."));
  assert.equal(looksLikeEcho("forty dollars a seat is too high for that segment", said), false);
  assert.equal(looksLikeEcho("no wait, that changed last week", said), false);
  assert.equal(looksLikeEcho("okay", said), false);
  assert.equal(looksLikeEcho("anything at all", new Set()), false);
});

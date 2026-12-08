import { test } from "node:test";
import assert from "node:assert/strict";
import { MeetingMemory } from "../server/memory/index.ts";

/** [what was said, a question about it, words that prove it reached the prompt] */
const FACTS: [string, string, string][] = [
  ["We decided to launch the beta on the fourteenth of March.", "when do we launch the beta?", "fourteenth of March"],
  ["We agreed Priya will own the database migration plan.", "who owns the database migration?", "Priya will own"],
  ["We decided the badge printer vendor is Halvorsen at nine thousand dollars.", "who is the badge printer vendor?", "Halvorsen"],
  ["We agreed the security review needs sign-off from Dmitri by Friday.", "who signs off the security review?", "Dmitri"],
  ["We decided the conference booth budget is capped at twelve thousand dollars.", "what is the conference booth budget?", "twelve thousand"],
  ["We agreed to drop the legacy export in the August release.", "when do we drop the legacy export?", "August release"],
  // Not phrased as a decision, so the digest does not keep it.
  ["The parking garage closes at seven on weekdays.", "when does the parking garage close?", "closes at seven"],
];

/** Facts first, then enough ordinary talk to seal and compress them. */
function meeting(filler: number): MeetingMemory {
  const mem = new MeetingMemory("compact");
  for (const [said] of FACTS) mem.add("you", said, false);
  for (let i = 0; i < filler; i++) {
    mem.add(i % 2 ? "you" : "room", `Filler remark number ${i} about nothing in particular today.`, false);
  }
  return mem;
}

for (const [label, filler] of [["one sealed segment", 50], ["three", 130], ["ten", 400]] as const) {
  test(`every fact reaches the prompt with ${label}`, () => {
    const mem = meeting(filler);
    for (const [, question, proof] of FACTS) {
      const s = mem.build(question);
      assert.ok((s.stable + s.retrieved).includes(proof), `"${question}" lost "${proof}"`);
    }
  });
}

test("a fact the digest dropped is quoted by retrieval", () => {
  const s = meeting(130).build("when does the parking garage close?");
  assert.equal(s.stable.includes("closes at seven"), false, "test needs a dropped fact");
  assert.match(s.retrieved, /parking garage closes at seven/);
});

test("retrieval quotes nothing unrelated to the question", () => {
  const s = meeting(130).build("when does the parking garage close?");
  assert.equal(/Filler remark/.test(s.retrieved), false);
});

test("retrieval does not repeat lines the digest already carries", () => {
  const s = meeting(130).build("when do we launch the beta?");
  for (const line of s.retrieved.split("\n").filter(Boolean)) {
    assert.equal(s.stable.includes(line), false, line);
  }
});

test("sealed history only ever grows at the end", () => {
  const mem = meeting(60);
  const before = mem.build("anything").stable;
  for (let i = 0; i < 45; i++) mem.add("room", `Later remark ${i} about the roadmap.`, false);
  assert.ok(mem.build("anything").stable.startsWith(before), "earlier prompt bytes changed");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { Trigger } from "../server/trigger.ts";

const asked = (text: string, speaker = "you") => {
  const res = new Trigger("hey copilot").feed(text, speaker);
  return res && "question" in res ? res.question : res;
};

test("wake phrase with a question returns the question", () => {
  assert.equal(asked("Hey copilot, what did we decide?"), "what did we decide?");
});

test("common mishearings of the wake phrase still match", () => {
  for (const heard of [
    "hey co-pilot what did we decide",
    "Hey, Copilot. What did we decide",
    "hi copilot what did we decide",
    "hay copilot what did we decide",
    "Here copilot, what did we decide",
    "hey co pilot what did we decide",
    "hey copilet what did we decide",
  ]) {
    assert.equal(String(asked(heard)).toLowerCase(), "what did we decide", heard);
  }
});

test("talking about the copilot does not wake it", () => {
  for (const heard of [
    "the copilot got that one wrong earlier",
    "our copilot budget is forty dollars a seat",
    "I think copilot is useful for this",
    "we should hey ask the pilot about it",
    "they compiled the report on Friday",
  ]) {
    assert.equal(asked(heard), null, heard);
  }
});

test("wake phrase alone waits for the question", () => {
  const t = new Trigger("hey copilot");
  assert.deepEqual(t.feed("Hey copilot.", "you"), { awaiting: true });
  assert.deepEqual(t.feed("what is the launch date", "you"), {
    question: "what is the launch date",
  });
});

test("only the person who said the wake phrase supplies the question", () => {
  const t = new Trigger("hey copilot");
  assert.deepEqual(t.feed("Hey copilot.", "you"), { awaiting: true });
  assert.equal(t.feed("sorry, go on, I was just saying", "room"), null);
  assert.deepEqual(t.feed("what is the launch date", "you"), {
    question: "what is the launch date",
  });
});

test("an unrelated line with no wake phrase is ignored", () => {
  assert.equal(asked("let us move the launch to March"), null);
});

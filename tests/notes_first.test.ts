// Tests for pi-agent/extensions/notes-first.ts: hidden instruction notes go before the question they came with.
// Run: node --test tests/notes_first.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

const { LABEL, notesFirst, default: register } = await import("../pi-agent/extensions/notes-first.ts");

const user = (t: string) => ({ role: "user", content: [{ type: "text", text: t }] });
const reply = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });
const note = (type: string, t: string) => ({ role: "custom", customType: type, content: t });
const texts = (ms: any[]) => ms.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p: any) => p.text).join("|")));

test("the question is the last thing the model reads: notes move before it, labelled", () => {
  const out = notesFirst([user("How do I make bread?"), note("cartridge-doctrine", "Doctrine."), note("voice-rules", "# Spoken replies")]);
  assert.deepEqual(out.map((m: any) => m.role), ["custom", "custom", "user"]);
  assert.deepEqual(texts(out), [`${LABEL}\nDoctrine.`, `${LABEL}\n# Spoken replies`, "How do I make bread?"]);
});

test("earlier turns keep their order, and the same history always gives the same messages (cached prefix)", () => {
  const history = [user("q1"), note("voice-rules", "rules"), reply("a1"), user("q2"), note("cartridge-doctrine", "doc")];
  const out = notesFirst(history);
  assert.deepEqual(texts(out), [`${LABEL}\nrules`, "q1", "a1", `${LABEL}\ndoc`, "q2"]);
  assert.deepEqual(notesFirst(history), out);
  assert.deepEqual(texts(notesFirst(history.slice(0, 3))), texts(out).slice(0, 3));   // a longer history extends it
});

test("other custom messages and notes not following a question stay where they are", () => {
  const gate = { role: "custom", customType: "lookup-gate", content: "gate" };
  const out = notesFirst([reply("a"), note("voice-rules", "rules"), user("q"), gate]);
  assert.deepEqual(texts(out), ["a", `${LABEL}\nrules`, "q", "gate"]);
});

test("training-rules notes an older conversation holds are left out (the system prompt has the rules)", () => {
  const out = notesFirst([user("q1"), note("training-rules", "old rules"), reply("a1"),
    user("q2"), note("training-rules", "new rules")]);
  assert.deepEqual(texts(out), ["q1", "a1", "q2"]);
});

test("a request with no notes is left alone", async () => {
  let handler: any;
  register({ on: (_e: string, h: any) => (handler = h) } as any);
  assert.equal(await handler({ messages: [user("q"), reply("a")] }), undefined);
  const r = await handler({ messages: [user("q"), note("voice-rules", "rules")] });
  assert.deepEqual(r.messages.map((m: any) => m.role), ["custom", "user"]);
});

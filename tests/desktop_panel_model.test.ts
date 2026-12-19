// Tests for cartridges/desktop/panel/PanelModel.js, the COS panel's logic (QML JavaScript, loaded here as plain JS).
// Run: node --test tests/desktop_panel_model.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const file = join(dirname(dirname(fileURLToPath(import.meta.url))), "cartridges", "desktop", "panel", "PanelModel.js");
const M: any = {};
vm.runInNewContext(readFileSync(file, "utf8").replace(/^\.pragma library$/m, ""), M);
// objects made in the vm context have its prototypes: compare plain copies
const answer = (out: string, code: number) => JSON.parse(JSON.stringify(M.answer(out, code)));
const payload = (json: string) => JSON.parse(JSON.stringify(M.payload(json)));

const line = (r: object) => JSON.stringify({ ok: false, observation: "", error: "", ...r });

test("a desktop command's result and a model's reply are shown; failures show the reason", () => {
  assert.deepEqual(answer(line({ ok: true, observation: "volume 0% -> 20%", answered_by: "desktop" }), 0),
    { ok: true, text: "volume 0% -> 20%" });
  assert.deepEqual(answer(line({ ok: true, observation: "A capacitor stores charge.", answered_by: "model" }), 0),
    { ok: true, text: "A capacitor stores charge." });
  assert.deepEqual(answer(line({ error: "no media player is open", answered_by: "desktop" }), 1),
    { ok: false, text: "no media player is open" });
});

test("output that is not the expected JSON is reported, never shown as an answer", () => {
  assert.equal(M.answer("Traceback (most recent call last):", 1).ok, false);
  assert.match(M.answer("", 127).text, /no answer \(exit 127\)/);
});

test("a long reply is cut with a mark", () => {
  const r = M.answer(line({ ok: true, observation: "x".repeat(M.MAX_REPLY + 50), answered_by: "model" }), 0);
  assert.equal(r.text.length, M.MAX_REPLY + "\n[...]".length);
});

test("the summon payload: text on one line and bounded; anything malformed is an empty, unsent request", () => {
  assert.deepEqual(payload('{"text": "louder", "send": true}'), { text: "louder", send: true });
  assert.deepEqual(payload('{"text": "two\\nlines\\there"}'), { text: "two lines here", send: false });
  assert.equal(M.payload(JSON.stringify({ text: "y".repeat(M.MAX_REQUEST + 10) })).text.length, M.MAX_REQUEST);
  for (const bad of ["", "{}", "not json", '{"text": 42, "send": "yes"}'])
    assert.deepEqual(payload(bad), { text: "", send: false });
});

test("a long question shows its end, so what is being typed stays in view", () => {
  const long = "word ".repeat(200) + "the end";
  const shown = M.tail(long);
  assert.equal(shown.length, M.SHOWN_QUESTION);
  assert.ok(shown.startsWith("…") && shown.endsWith("the end"));
  assert.equal(M.tail("short question"), "short question");
});

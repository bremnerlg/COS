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
const payload = (json: string, run = "/run/user/1000/cos") => JSON.parse(JSON.stringify(M.payload(json, run)));
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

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
  assert.deepEqual(payload('{"text": "louder", "send": true}'), { text: "louder", send: true, attach: "", attachName: "" });
  assert.deepEqual(payload('{"text": "two\\nlines\\there"}'), { text: "two lines here", send: false, attach: "", attachName: "" });
  assert.equal(M.payload(JSON.stringify({ text: "y".repeat(M.MAX_REQUEST + 10) })).text.length, M.MAX_REQUEST);
  for (const bad of ["", "{}", "null", "not json", '{"text": 42, "send": "yes"}'])
    assert.deepEqual(payload(bad), { text: "", send: false, attach: "", attachName: "" });
});

test("a long question shows its end, so what is being typed stays in view", () => {
  const long = "word ".repeat(200) + "the end";
  const shown = M.tail(long);
  assert.equal(shown.length, M.SHOWN_QUESTION);
  assert.ok(shown.startsWith("…") && shown.endsWith("the end"));
  assert.equal(M.tail("short question"), "short question");
});

test("an attachment is accepted only as a grab file in the runtime folder", () => {
  const run = "/run/user/1000/cos";
  assert.deepEqual(payload(JSON.stringify({ attach: `${run}/grab-1734567890123.txt`, attachName: "screen" })),
    { text: "", send: false, attach: `${run}/grab-1734567890123.txt`, attachName: "screen" });
  assert.equal(payload(JSON.stringify({ attach: `${run}/grab-1.txt`, attachName: "<b>x</b>" })).attachName, "selection");
  for (const bad of [`${run}/../../home/u/.ssh/id_ed25519`, "/etc/passwd", `${run}/grab-1.txt/../x`, `${run}x/grab-1.txt`, `${run}/grab-a.txt`])
    assert.deepEqual(payload(JSON.stringify({ attach: bad })), { text: "", send: false, attach: "", attachName: "" }, bad);
  assert.equal(payload(JSON.stringify({ attach: `${run}/grab-1.txt` }), "").attach, "");     // no runtime folder known
});

test("streamed lines become text, tool notes, confirmations and the final answer", () => {
  assert.deepEqual(plain(M.streamLine('{"type": "delta", "text": "Stores "}')), { kind: "delta", text: "Stores " });
  assert.deepEqual(plain(M.streamLine('{"type": "tool", "name": "lookup"}')), { kind: "tool", name: "lookup" });
  assert.deepEqual(plain(M.streamLine('{"type": "confirm", "id": "ui1", "title": "Flash the ESP32 board?", "message": "flash hello.bin"}')),
    { kind: "confirm", id: "ui1", title: "Flash the ESP32 board?", message: "flash hello.bin" });
  assert.deepEqual(plain(M.streamLine(line({ ok: true, observation: "Stores charge.", action: "ask", session: "/s/1.jsonl" }))),
    { kind: "final", ok: true, text: "Stores charge.", session: "/s/1.jsonl" });
  for (const bad of ["", "not json", "42", '{"type": "confirm"}', '{"type": "other"}'])
    assert.deepEqual(plain(M.streamLine(bad)), { kind: "none" }, bad);
  let t = "";
  for (const d of ["a", "b".repeat(M.MAX_REPLY)]) t = M.grow(t, d);
  assert.ok(t.endsWith("\n[...]") && t.length === M.MAX_REPLY + "\n[...]".length);
});

test("the panel clears stale attachments when opened without one and when dismissed", () => {
  const qml = readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "cartridges", "desktop", "panel", "Panel.qml"), "utf8");
  const open = qml.slice(qml.indexOf("function open("), qml.indexOf("function close("));
  assert.match(open, /root\.attach = payload\.attach \|\| ""/);
  assert.match(open, /root\.attachName = payload\.attach \? payload\.attachName : ""/);
  const dismiss = qml.slice(qml.indexOf("function dismiss("), qml.indexOf("function toggle("));
  assert.match(dismiss, /root\.attach = ""; root\.attachName = ""/);
});

test("the panel keeps the last exchanges, shortened", () => {
  let h: any[] = [];
  for (const n of [1, 2, 3, 4]) h = M.remember(h, `question ${n}`, `answer\n${n}`);
  assert.deepEqual(plain(h.map((x: any) => x.q)), ["question 2", "question 3", "question 4"]);
  assert.equal(M.earlier(h).split("\n\n")[0], "› question 2\nanswer 2");
  assert.equal(M.remember([], "q", "x".repeat(500))[0].a.length, M.SHOWN_EARLIER);
});

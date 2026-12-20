// Routing accuracy of pi-agent/extensions/cartridges.ts on labelled prompts (tests/data/mode_routing.tsv), with the
// repository's real mode and pack definitions. At least 95% of prompts must get the labelled mode, and 95% the
// labelled packs; every miss is printed.
// Run: node --test tests/modes.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDefinitions, route } from "../pi-agent/extensions/cartridges.ts";

const repo = join(import.meta.dirname, "..");
const { modes, packs } = loadDefinitions(join(repo, "cartridges"));
const rows = readFileSync(join(repo, "tests", "data", "mode_routing.tsv"), "utf8").split("\n")
  .filter((l) => l.trim() && !l.startsWith("#")).map((l) => l.split("\t"));
const sorted = (s: string) => (s === "-" ? [] : s.split(",")).sort().join(",");

test("the definitions load: six modes and six packs", () => {
  assert.deepEqual(modes.map((m) => m.id).sort(), ["coding", "design", "math", "quick", "research", "train"]);
  assert.deepEqual(packs.map((p) => p.id).sort(), ["asm-riscv", "asm-x86", "asm-xtensa", "c99", "desktop", "electronics"]);
  assert.ok(modes.every((m) => m.doctrine.startsWith("[Mode: ")));
});

test("questions about training in general, or feedback in circuits, are not the train mode", () => {
  for (const q of ["How do I train a model in PyTorch?", "Choose the feedback resistor for a gain of 10",
    "What is negative feedback in an op-amp?", "Explain the rule of thumb for decoupling capacitors", "Give me feedback on this essay"])
    assert.notEqual(route(modes, packs, q, undefined).mode, "train", q);
});

test("training words route to train, while general model-training and circuit feedback stay out", () => {
  const yes = ["Show my feedback records", "Could you learn from my feedback?", "Propose a rule for SI units",
    "Test rule-12 and then activate it", "Retire rule-3", "Train an adapter for COS on my corrections",
    "Fine-tune Skynet on my preference pairs", "Teach C3P0 my style", "Evaluate job-4 and deploy it",
    "Build a dataset from dataset ds-2", "Run cos-train status"];
  for (const q of yes) assert.equal(route(modes, packs, q, undefined).mode, "train", q);
  const no = ["How do I train a model in PyTorch?", "Choose the feedback resistor for a gain of 10",
    "What is negative feedback in an op-amp?", "Explain the rule of thumb for decoupling capacitors",
    "Give me feedback on this essay", "What is a transformer architecture?", "Write a rule engine in C"];
  for (const q of no) assert.notEqual(route(modes, packs, q, undefined).mode, "train", q);
});

test("at least 95% of labelled prompts get their mode, and 95% their packs", () => {
  let modeOk = 0, packOk = 0;
  const misses: string[] = [];
  for (const [prompt, mode, want] of rows) {
    const r = route(modes, packs, prompt, undefined);
    const gotPacks = r.packs.slice().sort().join(",");
    if (r.mode === mode) modeOk++;
    if (gotPacks === sorted(want)) packOk++;
    if (r.mode !== mode || gotPacks !== sorted(want)) misses.push(`  ${prompt}\n    want ${mode} [${sorted(want)}], got ${r.mode} [${gotPacks}]`);
  }
  console.log(`mode ${modeOk}/${rows.length}, packs ${packOk}/${rows.length}${misses.length ? "\nmisses:\n" + misses.join("\n") : ""}`);
  assert.ok(rows.length >= 150);
  assert.ok(modeOk / rows.length >= 0.95, `mode accuracy ${modeOk}/${rows.length}`);
  assert.ok(packOk / rows.length >= 0.95, `pack accuracy ${packOk}/${rows.length}`);
});

test("follow-ups: a sticky mode and its packs carry over; a new topic or explicit quick words change it", () => {
  const c = route(modes, packs, "Write a C function for the ESP32 that reads the ADC", undefined);
  assert.deepEqual(c, { mode: "coding", packs: ["c99"] });
  assert.deepEqual(route(modes, packs, "now make it faster", c), c);
  assert.deepEqual(route(modes, packs, "who was the author of that API?", c), c);   // a fact question inside a task
  assert.equal(route(modes, packs, "briefly, who was Ada Lovelace?", c).mode, "quick");
  assert.equal(route(modes, packs, "solve x^2 = 2", c).mode, "math");
  const q = route(modes, packs, "Who was Ada Lovelace?", undefined);
  assert.equal(route(modes, packs, "and her father?", q).mode, "quick");
});

test("a forced mode (pinned or one-shot) wins over the triggers, packs still load", () => {
  assert.deepEqual(route(modes, packs, "Write a C function for the ESP32", undefined, "design"), { mode: "design", packs: ["c99"] });
  assert.equal(route(modes, packs, "Who was Ada Lovelace?", undefined, "research").mode, "research");
});

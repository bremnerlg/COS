// The settings' defaults reproduce COS as it is without a settings file, and both readers agree: every mode loads
// from its cartridge.json unchanged when Mode tuning is empty; Mode tuning changes only what it names; the
// environment switches that decided before still decide (CART_DOCTRINE=0, COS_NO_NOTEBOOK=1, CART_NO_CASEBOOK=1,
// COS_REQUEST_LOG=0); settings commands are off, standard keys are on; and the Python reader (cos-settings) gives
// the value the TypeScript one does for every setting, from the same file and environment.
// Run: node --test tests/settings_defaults.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "settings-defaults-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const schemaFile = join(repo, "cartridges/lib/settings.json");
const settings: any = await import(join(repo, "pi-agent/extensions/options/settings.ts"));
const cartridges: any = await import(join(repo, "pi-agent/extensions/cartridges.ts"));
const none = { schema: schemaFile, file: join(dir, "missing.json"), env: {} };

test("without a settings file: slash settings off, standard keys, the bar and keepsakes on, auto mode, no mode tuning", () => {
  const value = (id: string) => settings.get(id, none);
  assert.equal(value("interface.slashSettings"), false);
  assert.equal(value("interface.keys"), "standard");
  for (const id of ["interface.bar", "interface.chips", "interface.hints", "interface.header", "interface.notes",
    "memory.remember", "memory.notebook", "memory.casebook", "memory.requestLog"]) assert.equal(value(id), true, id);
  assert.equal(value("assistant.mode"), "auto");
  const schema = settings.loadSchema(schemaFile);
  for (const s of schema.settings.filter((x: any) => x.id.startsWith("mode."))) assert.equal(value(s.id), null, s.id);
  assert.deepEqual(settings.problems(none), []);
});

test("every mode is its cartridge.json when Mode tuning is empty, and Mode tuning changes only what it names", () => {
  const { modes } = cartridges.loadDefinitions(join(repo, "cartridges"));
  assert.deepEqual(modes.map((m: any) => m.id).sort(), ["coding", "design", "math", "quick", "research"]);
  for (const m of modes) assert.equal(cartridges.tunedMode(m, () => null), m, m.id);
  const research = modes.find((m: any) => m.id === "research");
  const tuned = cartridges.tunedMode(research, (id: string) => ({ "mode.research.thinking": 512, "mode.research.searchCap": 4 } as any)[id] ?? null);
  assert.deepEqual(tuned.thinking, { first: 512, afterTool: Math.min(research.thinking.afterTool, 512), afterError: Math.min(research.thinking.afterError, 512) });
  assert.equal(tuned.searchCap, 4);
  assert.deepEqual(tuned.sampling, research.sampling);
  assert.equal(tuned.maxTokens, research.maxTokens);
  // the schema's limits hold every mode's own value, so a reset is never outside them
  const schema = settings.loadSchema(schemaFile);
  for (const m of modes) for (const [k, own] of [["temperature", m.sampling.temperature], ["searchCap", m.searchCap], ["thinking", m.thinking.first]] as const) {
    const s = schema.settings.find((x: any) => x.id === `mode.${m.id}.${k}`);
    if (!s || own === undefined) continue;
    assert.ok(own >= s.min && own <= s.max, `${s.id}: ${own} outside ${s.min}..${s.max}`);
  }
});

test("the environment switches decide as before, and say so", () => {
  const env = (e: Record<string, string>) => ({ ...none, env: e });
  assert.equal(settings.get("interface.notes", env({ CART_DOCTRINE: "0" })), false);
  assert.equal(settings.get("interface.notes", env({ CART_DOCTRINE: "1" })), true);
  assert.equal(settings.get("memory.notebook", env({ COS_NO_NOTEBOOK: "1" })), false);
  assert.equal(settings.get("memory.casebook", env({ CART_NO_CASEBOOK: "1" })), false);
  assert.equal(settings.get("memory.requestLog", env({ COS_REQUEST_LOG: "0" })), false);
  assert.match(settings.forcedBy("memory.requestLog", env({ COS_REQUEST_LOG: "0" })), /COS_REQUEST_LOG/);
  assert.equal(settings.forcedBy("memory.requestLog", none), "");
});

test("the Python reader gives the TypeScript reader's value for every setting", () => {
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ "interface.keys": "vim", "mode.math.thinking": 2048, "memory.casebook": false,
    "assistant.mode": "nonsense", "unknown.id": 1 }));
  const env = { COS_NO_NOTEBOOK: "1" };
  const from = { schema: schemaFile, file, env };
  const schema = settings.loadSchema(schemaFile);
  const ids = schema.settings.filter((s: any) => s.type !== "page").map((s: any) => s.id);
  const script = `import json,sys; sys.path.insert(0, ${JSON.stringify(join(repo, "cartridges/lib"))}); import cossettings as c
s = c.load_schema(${JSON.stringify(schemaFile)})
print(json.dumps({i: c.get(i, s) for i in ${JSON.stringify(ids)}}))`;
  const r = spawnSync("python3", ["-c", script], { env: { ...process.env, ...env, COS_SETTINGS_FILE: file }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const py = JSON.parse(r.stdout);
  for (const id of ids) assert.deepEqual(py[id], settings.get(id, from), id);
  assert.equal(py["interface.keys"], "vim");
  assert.equal(py["assistant.mode"], "auto");                             // an invalid value: the default
  assert.equal(py["memory.notebook"], false);                             // the environment wins
});

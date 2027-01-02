// Tests for pi-agent/extensions/models/server.ts: PROFILE.local.conf read and written, an assistant's page keeping
// changes until Apply, a restart that fails putting the old changes back, making a found model an assistant's model,
// the speed record from llama-server's timings, the slow-assistant chip, and wire() offering the page and recording.
// Run: node --test tests/models_server.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "models-server-"));
process.env.HOME = home;
process.env.COS_SETTINGS_FILE = join(home, "settings.json");
process.env.COS_AGENT_FILE = join(home, "agent.json");
process.env.COS_SETTINGS_SCHEMA = join(import.meta.dirname, "..", "cartridges/lib/settings.json");
const server = await import("../pi-agent/extensions/models/server.ts");
const logic = await import("../pi-agent/extensions/models/logic.ts");

const UABL = "# uabl\nmodel /m/uabl.gguf\nctx-size 24576\nspec-type draft-mtp,ngram-mod\nspec-draft-n-max 3\n" +
  "cache-type-k-draft q8_0\ncache-type-v-draft q8_0\nchat-template-file /t/qwen3.5.jinja\nsleep-idle-seconds 1800\n";

/** A profiles folder with the uabl profile, a speed file, and a fake qwen-server that runs PROFILE (or none). */
function setup(running = "uabl", restartCode = 0) {
  const dir = mkdtempSync(join(home, "profiles-"));
  writeFileSync(join(dir, "uabl.conf"), UABL);
  writeFileSync(join(dir, "core.conf"), "# core\nmodel /m/core.gguf\nctx-size 16384\n");
  const calls: string[][] = [];
  const notes: Array<[string, string]> = [];
  let restarts = 0;
  const piDir = join(dir, "pi");
  mkdirSync(piDir);
  writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { local: { models: [{ id: "qwen3.5-4b-uabl", contextWindow: 24576, maxTokens: 8192 }] } } }));
  writeFileSync(join(piDir, "settings.json"), JSON.stringify({ theme: "dark", compaction: { modelOverrides: { "local/qwen3.5-4b-uabl": server.budget(24576) } } }));
  const deps = {
    dir, piDir, speedFile: join(dir, "speed.json"), candidates: () => [] as any[],
    exec: async (_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "status") return { code: 0, stdout: running ? `running: ${running} (:9931), {"status":"ok"}` : "not running", stderr: "" };
      restarts += 1;
      return restarts === 1 && restartCode ? { code: restartCode, stdout: "model crashed: not enough GPU memory.", stderr: "" } : { code: 0, stdout: "ready", stderr: "" };
    },
    notify: (text: string, level: string) => notes.push([level, text]),
  };
  return { dir, deps, calls, notes };
}
const row = (page: any, id: string) => page.rows().find((r: any) => r.id === id);

test("local changes: kept only when they differ from the profile, written and read back, removed when none", () => {
  const { dir } = setup();
  const base = server.readProfile(dir, "uabl");
  assert.equal(base["ctx-size"], "24576");
  server.writeLocal(dir, "uabl", { set: { "ctx-size": "8192" }, drop: ["spec-type"] });
  assert.match(readFileSync(join(dir, "uabl.local.conf"), "utf8"), /^# uabl: changes made in Options.*\nctx-size 8192\n!spec-type\n$/);
  const local = server.readLocal(dir, "uabl");
  assert.deepEqual(local, { set: { "ctx-size": "8192" }, drop: ["spec-type"] });
  const s = server.served(base, local);
  assert.equal(s["ctx-size"], "8192");
  assert.equal(s["spec-type"], undefined);
  assert.equal(s.model, "/m/uabl.gguf");
  server.writeLocal(dir, "uabl", { set: {}, drop: [] });
  assert.equal(existsSync(join(dir, "uabl.local.conf")), false);
});

test("an assistant's page keeps changes until Apply; Apply restarts the server that runs it", async () => {
  const { dir, deps, calls, notes } = setup();
  const page = server.assistantPage(deps, "uabl");
  assert.equal(page.title, "Skynet");
  row(page, "ctx").cycle(1);                                             // 24576 -> 32768
  row(page, "mtp").cycle(1);                                             // drafting off
  row(page, "idle").cycle(-1);                                           // 1800 -> 900
  assert.equal(row(page, "ctx").value, "32,768 tokens");
  assert.equal(row(page, "mtp").value, "off");
  assert.equal(row(page, "draft"), undefined);                           // no draft count without drafting
  assert.equal(row(page, "apply").value, "not applied");
  assert.equal(existsSync(join(dir, "uabl.local.conf")), false);         // nothing written yet
  await row(page, "apply").run();
  const local = server.readLocal(dir, "uabl");
  assert.deepEqual(local.set, { "ctx-size": "32768", "sleep-idle-seconds": "900" });
  assert.deepEqual([...local.drop].sort(), ["cache-type-k-draft", "cache-type-v-draft", "spec-draft-n-max", "spec-type"]);
  assert.deepEqual(calls, [["status"], ["restart"]]);
  assert.match(notes.at(-1)![1], /Skynet's model server restarted/);
  assert.equal(row(page, "apply").value, "no changes");
  row(page, "mtp").cycle(1);                                             // drafting back on: the profile's lines again
  row(page, "idle").cycle(-1); row(page, "idle").cycle(-1);              // 900 -> 300 -> never
  await row(page, "apply").run();
  assert.deepEqual(server.readLocal(dir, "uabl"), { set: { "ctx-size": "32768" }, drop: ["sleep-idle-seconds"] });
  await row(page, "reset").run();
  assert.equal(existsSync(join(dir, "uabl.local.conf")), false);
});

test("a restart that fails puts the previous changes back, restarts with them and says why", async () => {
  const { dir, deps, calls, notes } = setup("uabl", 1);
  server.writeLocal(dir, "uabl", { set: { "ctx-size": "16384" }, drop: [] });
  const page = server.assistantPage(deps, "uabl");
  row(page, "ctx").cycle(1); row(page, "ctx").cycle(1); row(page, "ctx").cycle(1);   // 16384 -> 65536
  await row(page, "apply").run();
  assert.deepEqual(server.readLocal(dir, "uabl"), { set: { "ctx-size": "16384" }, drop: [] });
  assert.deepEqual(calls, [["status"], ["restart"], ["restart"]]);
  assert.equal(notes.at(-1)![0], "warning");
  assert.match(notes.at(-1)![1], /did not start with the changes, so they were undone\. model crashed: not enough GPU memory/);
  assert.equal(row(page, "ctx").value, "16,384 tokens");
});

test("a server that runs another assistant is not restarted: the change waits for the next start", async () => {
  const { dir, deps, calls, notes } = setup("core");
  const page = server.assistantPage(deps, "uabl");
  row(page, "ctx").cycle(-1);
  await row(page, "apply").run();
  assert.deepEqual(calls, [["status"]]);
  assert.match(notes.at(-1)![1], /from the next start/);
  assert.equal(server.readLocal(dir, "uabl").set["ctx-size"], "16384");
});

test("making a found model the assistant's: its file, a context it supports, no drafting or template it cannot use", () => {
  const { dir } = setup();
  const base = server.readProfile(dir, "uabl");
  const none = { set: {}, drop: [] };
  const llama = server.modelChanges(none, base, { name: "Llama", path: "/h/llama.gguf", ctx: 8192, arch: "llama", chat: true });
  assert.equal(llama.set.model, "/h/llama.gguf");
  assert.equal(llama.set["ctx-size"], "8192");
  assert.ok(llama.drop.includes("spec-type") && llama.drop.includes("chat-template-file"));
  const qwen = server.modelChanges(none, base, { name: "Qwen", path: "/h/q.gguf", ctx: 262144, arch: "qwen35", mtp: true, chat: true });
  assert.deepEqual(qwen, { set: { model: "/h/q.gguf" }, drop: [] });
  const { deps } = setup();
  deps.candidates = () => [{ name: "Qwen", path: "/h/q.gguf", ctx: 262144, arch: "qwen35", mtp: true, chat: true }, { name: "Embed", path: "/e", ctx: 0, arch: "bert", chat: false }];
  const page = server.assistantPage(deps, "uabl");
  const choice = row(page, "model").open();
  assert.deepEqual(choice.rows().map((r: any) => r.label), ["Qwen"]);      // chat models only
  choice.rows()[0].run();
  assert.equal(row(page, "model").value, "q.gguf");
  assert.equal(row(page, "model").changed, true);
});

test("the speed record: llama-server's timings per profile, the median, a new model starts afresh; the chip flags a slow one", () => {
  const { dir } = setup();
  const file = join(dir, "speed.json");
  assert.equal(server.recordSpeed({ choices: [] }, "uabl", "/m/a.gguf", file), false);                          // no timings
  assert.equal(server.recordSpeed({ timings: { predicted_n: 5, predicted_per_second: 80 } }, "uabl", "/m/a.gguf", file), false);   // too short
  for (const s of [10, 12, 30]) server.recordSpeed({ timings: { predicted_n: 100, predicted_per_second: s } }, "uabl", "/m/a.gguf", file);
  assert.deepEqual(server.measured("uabl", file), { speed: 12, n: 3 });
  assert.equal(server.speedChip("uabl", file), "Skynet: 12 tok/s");                                             // below 20
  writeFileSync(process.env.COS_SETTINGS_FILE!, JSON.stringify({ "models.speedTarget": 10 }));
  assert.equal(server.speedChip("uabl", file), "");
  writeFileSync(process.env.COS_SETTINGS_FILE!, "{}");
  server.recordSpeed({ timings: { predicted_n: 100, predicted_per_second: 70 } }, "uabl", "/m/b.gguf", file);
  assert.deepEqual(server.measured("uabl", file), { speed: 70, n: 1 });
  assert.equal(server.speedChip("uabl", file), "");                                                             // too few replies
  assert.equal(server.speedChip("found-x", file), "");                                                          // not an assistant
});

test("wire() offers the Model server page with its chip and records each reply's speed for the running profile", async () => {
  const { dir } = setup();
  const speedFile = join(dir, "speed.json"), runningFile = join(dir, "running");
  writeFileSync(runningFile, "uabl\n");
  const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
  const offers: any[] = [];
  const pi = {
    on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
    registerCommand: () => {}, registerProvider: () => {}, unregisterProvider: () => {},
    events: { emit: (ch: string, d: any) => { if (ch === "cos:options-page") offers.push(d); } },
  };
  mkdirSync(join(dir, "pulls"), { recursive: true });
  logic.wire(pi as any, () => [], dir, { speedFile, runningFile, pullsDir: join(dir, "pulls") });
  const ctx = { ui: { notify: () => {}, setStatus: () => {} }, model: undefined };
  for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
  const offer = offers.find((o) => o.id === "models.server");
  assert.ok(offer);
  assert.deepEqual(offer.page(ctx).rows().map((r: any) => r.label), ["C3P0", "Skynet"]);
  for (let i = 0; i < 3; i++) for (const h of handlers.get("provider_stream_event") ?? []) h({ data: { timings: { predicted_n: 64, predicted_per_second: 9.5 } } }, ctx);
  assert.deepEqual(JSON.parse(readFileSync(speedFile, "utf8")).uabl, { model: "/m/uabl.gguf", speeds: [9.5, 9.5, 9.5] });
  assert.equal(offer.chip(), "Skynet: 10 tok/s");
  for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
});

test("a new context size reaches Pi: its window, answer size and compaction budget; a failed restart puts them back", async () => {
  const pi = (dir: string) => ({ m: JSON.parse(readFileSync(join(dir, "pi/models.json"), "utf8")).providers.local.models[0],
    st: JSON.parse(readFileSync(join(dir, "pi/settings.json"), "utf8")) });
  assert.deepEqual(server.budget(24576), { reserveTokens: 8192, keepRecentTokens: 3072 });     // as lib/steps.sh budget
  assert.deepEqual(server.budget(8192), { reserveTokens: 2730, keepRecentTokens: 1024 });
  const ok = setup();
  const page = server.assistantPage(ok.deps, "uabl");
  row(page, "ctx").cycle(-1); row(page, "ctx").cycle(-1);                                      // 24576 -> 8192
  await row(page, "apply").run();
  let p = pi(ok.dir);
  assert.equal(p.m.contextWindow, 8192); assert.equal(p.m.maxTokens, 4096);
  assert.deepEqual(p.st.compaction.modelOverrides["local/qwen3.5-4b-uabl"], server.budget(8192));
  assert.equal(p.st.theme, "dark");                                                           // the rest kept
  assert.match(ok.notes.at(-1)![1], /8,192-token window for it from COS's next start/);
  row(page, "ctx").cycle(1); row(page, "ctx").cycle(1); row(page, "ctx").cycle(1);             // -> 32768
  await row(page, "apply").run();
  assert.equal(pi(ok.dir).m.maxTokens, 8192);                                                 // capped again at 8192
  const bad = setup("uabl", 1);
  const p2 = server.assistantPage(bad.deps, "uabl");
  row(p2, "ctx").cycle(1);
  await row(p2, "apply").run();
  p = pi(bad.dir);
  assert.equal(p.m.contextWindow, 24576);
  assert.deepEqual(p.st.compaction.modelOverrides["local/qwen3.5-4b-uabl"], server.budget(24576));
});

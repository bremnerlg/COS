// Integration tests for pi-agent/extensions/desktop: the real extension, a fake Pi, and a fake cos-desktop that logs
// its arguments. The desktop cartridge's real cartridge.json supplies the trigger patterns. The extension imports
// typebox and pi-ai at run time, which only Pi's own install provides: the test loads a copy of it next to a link to
// those packages, and skips without COS's Pi and on Windows, where there is no Hyprland desktop to control.
// Run: node --test tests/desktop_extension.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), "desktop-ext-"));
const bin = join(dir, "desktop", "bin", "cos-desktop");
const log = join(dir, "calls.log");
mkdirSync(dirname(bin), { recursive: true });
writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
r() { printf '{"ok": %s, "action": "%s", "target": "", "observation": "%s", "verified": %s, "needs_confirmation": %s, "error": "%s", "command": %s}\\n' "$@"; }
case "$1" in
  cues) cd "${join(repo, "cartridges", "desktop")}" && exec python3 -B -m dk.cli cues ;;     # the real router's patterns
  do) case "$2" in *"guitar"*) r false do "" false false "not a desktop command" null ;;
                   *) r true volume "volume 40% -> 20%" true false "" '{"verb": "volume", "value": "20"}' ;; esac ;;
  open) case "$*" in *--confirmed*) r true open "opened it" true false "" null ;;
                     *danger*) r false open "" false true "needs confirmation" null ;;
                     *) r true open "opened Spotify" true false "" null ;; esac ;;
  *) r true "$1" "fine" true false "" null ;;
esac
`);
chmodSync(bin, 0o755);
const piModules = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent/node_modules");
const skip = process.platform === "win32" ? "the desktop tools are for Hyprland on Linux"
  : existsSync(join(piModules, "typebox")) ? false : "COS's Pi is not installed (needs its typebox and pi-ai)";
const ext = join(dir, "ext");
mkdirSync(ext);
copyFileSync(join(repo, "pi-agent", "extensions", "desktop", "index.ts"), join(ext, "index.ts"));
if (!skip) symlinkSync(piModules, join(ext, "node_modules"));
process.env.COS_DESKTOP_BIN = bin;
process.env.PI_CODING_AGENT_DIR = dir;
process.env.HYPRLAND_INSTANCE_SIGNATURE = "test";

type Handler = (event: any, ctx: any) => any;
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: any[] = [];
  const sentOptions: any[] = [];
  const spokenLines: string[] = [];
  const pi = {
    on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, c: any) => commands.set(n, c),
    sendMessage: (m: any, options?: any) => { sent.push(m); sentOptions.push(options); },
    exec: (cmd: string, args: string[], opts: { timeout?: number } = {}) => new Promise((resolve) =>
      execFile(cmd, args, { timeout: opts.timeout }, (e: any, stdout, stderr) =>
        resolve({ stdout, stderr, code: e ? (typeof e.code === "number" ? e.code : 1) : 0 }))),
    events: { on: () => {}, emit: (e: string, d: string) => { if (e === "cos:say") spokenLines.push(d); } },
  };
  return { pi, handlers, tools, commands, sent, sentOptions, spokenLines };
}
let confirmAnswer = false;
const notes: string[] = [];
const ctx = { ui: { notify: (m: string) => notes.push(m), confirm: async () => confirmAnswer } };
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
let mod: any;
let p: ReturnType<typeof fakePi>;
const emit = async (e: string, event: any) => {
  let r: any;
  for (const h of p.handlers.get(e) ?? []) r = await h({ type: e, ...event }, ctx);
  return r;
};

before(async () => {
  if (skip) return;
  mod = await import(join(ext, "index.ts"));
  p = fakePi();
  mod.default(p.pi);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test("outside a Hyprland session nothing is registered", { skip }, () => {
  const q = fakePi();
  delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
  try { mod.default(q.pi); } finally { process.env.HYPRLAND_INSTANCE_SIGNATURE = "test"; }
  assert.equal(q.tools.size + q.handlers.size + q.commands.size, 0);
  assert.deepEqual([...p.tools.keys()].sort(), ["desktop_open", "desktop_search", "system_do"]);
});

test("a plain desktop command runs without the model and is shown", { skip }, async () => {
  const r = await emit("input", { text: "set the volume to 20 percent", source: "interactive" });
  assert.deepEqual(r, { action: "handled" });
  assert.ok(calls().includes("do set the volume to 20 percent"));
  assert.match(p.sent.at(-1).content, /done, checked: volume 40% -> 20%/);
  assert.equal(p.sent.at(-1).display, true);
  assert.equal(p.sentOptions.at(-1)?.triggerTurn, false);
  assert.deepEqual(p.spokenLines.at(-1), "Volume set.");
});

test("the spoken line names the failure and says the time", { skip }, () => {
  assert.equal(mod.spoken({ ok: false, action: "media", error: "no media player is open" }), "Not done: no media player is open.");
  assert.equal(mod.spoken({ ok: true, action: "status" }), "Done.");
  assert.equal(mod.spoken({ ok: true, action: "time", observation: "Saturday 19 December 2026, 23:41 (EST)" }),
    "Saturday 19 December 2026, 23:41 (EST)");
});

test("a message no trigger matches never starts cos-desktop", { skip }, async () => {
  const n = calls().length;
  assert.deepEqual(await emit("input", { text: "what is a monad?", source: "interactive" }), { action: "continue" });
  assert.equal(calls().length, n);
});

test("a message the router does not map to a command goes to the model", { skip }, async () => {
  assert.deepEqual(await emit("input", { text: "turn the volume knob on a guitar amp up", source: "interactive" }), { action: "continue" });
});

test("the tools pass the person's latest message as --asked", { skip }, async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "show me videos of cats" });
  const r = await p.tools.get("desktop_search").execute("1", { query: "cats", site: "youtube" }, undefined, undefined, ctx);
  assert.ok(calls().includes("search --site youtube cats --asked show me videos of cats"));
  assert.match(r.content[0].text, /^done, checked/);
  await p.tools.get("system_do").execute("2", { action: "remind", minutes: 10, message: "tea" }, undefined, undefined, ctx);
  assert.ok(calls().includes("remind 10 tea --asked show me videos of cats"));
  await p.tools.get("system_do").execute("3", { action: "pause" }, undefined, undefined, ctx);
  assert.ok(calls().includes("media pause --asked show me videos of cats"));
});

test("an action that needs confirmation asks, and reruns confirmed only on yes", { skip }, async () => {
  confirmAnswer = false;
  let r = await p.tools.get("desktop_open").execute("4", { target: "danger" }, undefined, undefined, ctx);
  assert.match(r.content[0].text, /declined/);
  assert.equal(calls().filter((c) => c.includes("--confirmed")).length, 0);
  confirmAnswer = true;
  r = await p.tools.get("desktop_open").execute("5", { target: "danger" }, undefined, undefined, ctx);
  assert.equal(calls().filter((c) => c.includes("--confirmed")).length, 1);
  assert.match(r.content[0].text, /opened it/);
});

test("/desktop reflex off sends everything to the model, and is remembered", { skip }, async () => {
  await p.commands.get("desktop").handler("reflex off", ctx);
  const n = calls().length;
  assert.deepEqual(await emit("input", { text: "set the volume to 20 percent", source: "interactive" }), { action: "continue" });
  assert.equal(calls().length, n);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "desktop.json"), "utf8")), { reflex: false });
  await p.commands.get("desktop").handler("reflex on", ctx);
});

test("every utterance the route eval says must route passes the router's own cues (so it reaches the router)", { skip }, async () => {
  const cues = JSON.parse((await p.pi.exec(bin, ["cues"])).stdout).map((c: string) => new RegExp(c, "i"));
  const tsv = readFileSync(join(repo, "cartridges", "desktop", "eval", "route.tsv"), "utf8").split("\n");
  const missed = tsv.filter((l) => l && !l.startsWith("#") && l.split("\t")[1] !== "-")
    .map((l) => l.split("\t")[0]).filter((t) => !cues.some((r: RegExp) => r.test(t)));
  assert.deepEqual(missed, []);
});

test("a long message is not checked at all", { skip }, async () => {
  const n = calls().length;
  assert.deepEqual(await emit("input", { text: "louder ".repeat(40), source: "interactive" }), { action: "continue" });
  assert.equal(calls().length, n);
});

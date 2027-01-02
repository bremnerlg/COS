// Tests for the Options panel (pi-agent/extensions/options/panel.ts), the command classes (commands.ts) and the
// extension's wiring (logic.ts): setting rows of each type, a setting an environment variable decides, pages of groups
// and sub-groups, offered pages, reset, search from the first page, Pi's default model and thinking level, the slash
// menu without settings commands, a settings command typed at the prompt, and the bar's entries. Settings, Pi's
// settings and the bar's first-run mark live in a temporary folder; the wiring needs COS's Pi (skipped without it).
// Run: node --test tests/options_panel.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "options-panel-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const schema = join(repo, "cartridges/lib/settings.json");
let n = 0;
/** A fresh settings file (and Pi settings file) for one test. */
const fresh = () => { n++; return { schema, file: join(dir, `settings-${n}.json`), env: {} as Record<string, string | undefined> }; };

const panel: any = await import(join(repo, "pi-agent/extensions/options/panel.ts"));
const commands: any = await import(join(repo, "pi-agent/extensions/options/commands.ts"));
const settings: any = await import(join(repo, "pi-agent/extensions/options/settings.ts"));
// COS's Pi: menu.ts and the wiring need its packages (a copy of the extensions beside links to them)
const piDir = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent");
const tuiDir = join(piDir, "node_modules/@earendil-works/pi-tui");
const skip = existsSync(tuiDir) ? false : "COS's Pi is not installed (needs its pi-tui)";
const ext = join(dir, "extensions");
cpSync(join(repo, "pi-agent/extensions"), ext, { recursive: true });
if (!skip) {
  mkdirSync(join(ext, "node_modules/@earendil-works"), { recursive: true });
  symlinkSync(tuiDir, join(ext, "node_modules/@earendil-works/pi-tui"));
  symlinkSync(piDir, join(ext, "node_modules/@earendil-works/pi-coding-agent"));
}

const menu: any = skip ? {} : await import(join(ext, "options/menu.ts"));

/** A context whose dialogs answer from a script, and a Pi whose events are recorded. */
function harness(answers: unknown[] = []) {
  const notes: string[] = [];
  const emitted: Array<[string, any]> = [];
  const ctx = {
    model: { provider: "local", id: "qwen3.5-4b-uabl" },
    modelRegistry: { getAvailable: () => [{ provider: "local", id: "qwen3.5-4b", name: "Qwen3.5 4B" }, { provider: "local", id: "qwen3.5-4b-uabl" }] },
    ui: { notify: (m: string) => notes.push(m), input: async () => answers.shift(), confirm: async () => answers.shift() },
  };
  const chosen: unknown[] = [];
  const levels: string[] = [];
  const pi = {
    events: { emit: (c: string, d: unknown) => { emitted.push([c, d]); } },
    setModel: async (m: unknown) => { chosen.push(m); return true; },
    setThinkingLevel: (l: string) => { levels.push(l); }, getThinkingLevel: () => "medium",
  };
  return { ctx, pi, notes, emitted, chosen, levels };
}
const deps = (h: ReturnType<typeof harness>, from: any, offers = new Map()) => ({ pi: h.pi, offers, from, piSettings: join(dir, `pi-${n}.json`) });
const setting = (id: string) => settings.settingOf(id, settings.loadSchema(schema));

test("a toggle and a choice change on Enter and are saved; the dot marks a change; every change is announced", () => {
  const from = fresh(), h = harness();
  const d = deps(h, from);
  const row = (id: string) => panel.settingRow(setting(id), h.ctx, d);
  assert.equal(row("interface.hints").value, "on");
  assert.equal(row("interface.hints").changed, false);
  row("interface.hints").cycle(1);
  assert.equal(row("interface.hints").value, "off");
  assert.equal(row("interface.hints").changed, true);
  row("interface.keys").cycle(1);
  assert.equal(row("interface.keys").value, "Emacs");
  row("interface.keys").cycle(-1);
  row("interface.keys").cycle(-1);
  assert.equal(row("interface.keys").value, "Vim");
  assert.deepEqual(JSON.parse(readFileSync(from.file, "utf8")), { "interface.hints": false, "interface.keys": "vim" });
  assert.deepEqual(h.emitted.map(([c, v]) => [c, v.id, v.value]).at(-1), ["cos:setting", "interface.keys", "vim"]);
  assert.match(row("interface.keys").help, /Vim adds NORMAL and INSERT modes\. · applies now$/);
});

test("a number is asked for and checked; empty gives back the mode's own", async () => {
  const from = fresh(), h = harness(["3000", "abc", "99999", ""]);
  const row = () => panel.settingRow(setting("mode.research.thinking"), h.ctx, deps(h, from));
  assert.equal(row().value, "the mode's own");
  await row().run();
  assert.equal(row().value, "3000");
  await row().run();
  assert.match(h.notes.at(-1)!, /abc is not a number/);
  await row().run();
  assert.ok(h.notes.at(-1)!.length > 0 && row().value === "3000");     // out of range: refused, the value stays
  await row().run();
  assert.equal(row().value, "the mode's own");
});

test("an empty number whose default is a value puts the default back (the prompt says so)", async () => {
  const from = fresh(), h = harness(["40", ""]);
  const row = () => panel.settingRow(setting("models.speedTarget"), h.ctx, deps(h, from));
  await row().run();
  assert.deepEqual([row().value, row().changed], ["40", true]);
  await row().run();
  assert.deepEqual([row().value, row().changed], ["20", false]);
  assert.equal(h.notes.length, 0);                                       // nothing refused
  assert.deepEqual(h.emitted.map(([c, v]) => [c, v.id, v.value]).at(-1), ["cos:setting", "models.speedTarget", 20]);
});

test("a setting an environment variable decides is shown locked, naming the variable", () => {
  const from = { ...fresh(), env: { CART_DOCTRINE: "0" } }, h = harness();
  const row = panel.settingRow(setting("interface.notes"), h.ctx, deps(h, from));
  assert.equal(row.value, "off");
  assert.match(row.locked, /CART_DOCTRINE/);
  assert.equal(row.cycle, undefined);
});

test("pages: a group's settings then its reset; Mode tuning is a page of its own; a page nobody offers is left out", async () => {
  const from = fresh(), h = harness([true]);
  const d = deps(h, from);
  const memory = panel.pageOf("group:memory", h.ctx, d)();
  assert.deepEqual(memory.rows().map((r: any) => r.label), ["Persistent memory (/remember)", "Notebook of findings",
    "Casebooks of verified solutions", "Request log", "Reset this page"]);
  const assistant = panel.pageOf("group:assistant", h.ctx, d)();
  const labels = assistant.rows().map((r: any) => r.label);
  assert.ok(labels.includes("Mode tuning") && labels.includes("Default assistant") && labels.includes("Thinking level"));
  assert.ok(!labels.includes("Temperature") && !labels.includes("Assistant names"));   // nobody offered them here
  const tuning = assistant.rows().find((r: any) => r.label === "Mode tuning").open();
  assert.equal(tuning.rows()[0].label, "Quick: temperature");
  assert.equal(tuning.rows().length, 19 + 1);
  assert.equal(panel.pageOf("voice.settings", h.ctx, d), undefined);
  // reset: asks, then puts the page's settings back and announces each
  panel.settingRow(setting("memory.requestLog"), h.ctx, d).cycle(1);
  await memory.rows().at(-1).run();
  assert.equal(settings.get("memory.requestLog", from), true);
  assert.match(h.notes.at(-1)!, /1 setting back to the default/);
  assert.ok(h.emitted.some(([c, v]) => c === "cos:setting" && v.id === "memory.requestLog" && v.value === true));
});

test("the first page: groups with something to show, then Reset everything; searching finds settings in sub-pages", { skip }, () => {
  const from = fresh(), h = harness();
  const offers = new Map([["voice.settings", { id: "voice.settings", page: () => ({ id: "voice.settings", title: "Voice settings", rows: () => [] }) }]]);
  const root = panel.rootPage(h.ctx, deps(h, from));
  assert.deepEqual(root.rows().map((r: any) => r.label), ["Assistant & modes", "Lookup & sources", "Models & server", "Training & evaluation", "Memory & keepsakes", "Interface", "Reset everything"]);
  const withVoice = panel.rootPage(h.ctx, deps(h, from, offers));
  assert.ok(withVoice.rows().some((r: any) => r.label === "Voice"));
  const found = (q: string) => menu.filterRows(root.searchRows(), q).map((r: any) => r.label);
  assert.deepEqual(found("vim"), ["Editing keys"]);
  assert.ok(found("research thinking").includes("Research: thinking budget (tokens)"));
  assert.ok(found("mode tuning").length >= 19);                          // a sub-page's name finds its settings
});

test("Default assistant and Thinking level: Enter uses one now and makes it Pi's default, keeping Pi's other settings", async () => {
  const from = fresh(), h = harness();
  const d = deps(h, from);
  writeFileSync(d.piSettings, JSON.stringify({ defaultProvider: "local", defaultModel: "qwen3.5-4b-uabl", theme: "dark" }));
  const assistantRows = panel.pageOf("group:assistant", h.ctx, d)().rows();
  assert.equal(assistantRows.find((r: any) => r.label === "Default assistant").value, "qwen3.5-4b-uabl");
  const page = panel.pageOf("assistant.default", h.ctx, d)();
  assert.deepEqual(page.rows().map((r: any) => [r.label, r.value]), [["Qwen3.5 4B (qwen3.5-4b)", ""], ["qwen3.5-4b-uabl", "default, in use"]]);
  await page.rows()[0].run();
  assert.deepEqual(h.chosen, [{ provider: "local", id: "qwen3.5-4b", name: "Qwen3.5 4B" }]);
  assert.deepEqual(JSON.parse(readFileSync(d.piSettings, "utf8")), { defaultProvider: "local", defaultModel: "qwen3.5-4b", theme: "dark" });
  const thinking = panel.pageOf("assistant.thinking", h.ctx, d)();
  assert.equal(thinking.rows().find((r: any) => r.label === "medium").value, "in use");
  thinking.rows().find((r: any) => r.label === "high").cycle(1);
  assert.deepEqual(h.levels, ["high"]);
  assert.equal(JSON.parse(readFileSync(d.piSettings, "utf8")).defaultThinkingLevel, "high");
});

test("command classes: whole settings commands, settings words of directives, and everything else", () => {
  const page = (t: string) => commands.settingsPageOf(commands.commandOf(t));
  assert.equal(page("/mode"), "group:assistant");
  assert.equal(page("/mode research"), "group:assistant");
  assert.equal(page("/source disable wikipedia"), "lookup.sources");
  assert.equal(page("/options"), "root");
  assert.equal(page("/lookup"), "group:lookup");
  assert.equal(page("/lookup status"), undefined);                       // a service, not a setting
  assert.equal(page("/pref list"), "group:training");
  assert.equal(page("/pref add Be brief"), undefined);                   // a directive
  assert.equal(page("/train bad too long"), undefined);
  assert.equal(page("/research why is the sky blue"), undefined);
  assert.equal(commands.commandOf("not a command"), undefined);
  assert.equal(commands.hiddenName("model"), true);
  assert.equal(commands.hiddenName("pref"), false);
});

test("the slash menu without settings commands: names hidden, settings words of directives hidden, the rest kept", async () => {
  let hide = true;
  const calls: unknown[] = [];
  const base = {
    triggerCharacters: ["/"],
    getSuggestions: async (lines: string[]) => {
      const t = lines[0];
      if (t === "/") return { prefix: "/", items: ["mode", "model", "research", "pref", "source"].map((v) => ({ value: v, label: v })) };
      if (t === "/pref ") return { prefix: "", items: ["add", "list", "on", "test"].map((v) => ({ value: v, label: v })) };
      if (t === "/mode") return { prefix: "/mode", items: [{ value: "mode", label: "mode" }] };
      return { prefix: "", items: [{ value: "file.txt", label: "file.txt" }] };
    },
    applyCompletion: (...a: unknown[]) => { calls.push(a); return { lines: ["x"], cursorLine: 0, cursorCol: 1 }; },
  };
  const w = commands.hidingSettings(base, () => hide);
  const values = async (t: string) => (await w.getSuggestions([t], 0, t.length, { signal: new AbortController().signal }))?.items.map((i: any) => i.value);
  assert.deepEqual(await values("/"), ["research", "pref"]);
  assert.deepEqual(await values("/pref "), ["add"]);
  assert.equal(await values("/mode"), undefined);                        // nothing left: no menu at all
  assert.deepEqual(await values("see "), ["file.txt"]);
  hide = false;
  assert.deepEqual(await values("/"), ["mode", "model", "research", "pref", "source"]);
  assert.deepEqual(w.triggerCharacters, ["/"]);
  w.applyCompletion(["/re"], 0, 3, { value: "research" }, "/re");
  assert.equal(calls.length, 1);
});

/** What Emacs mode adds to Pi's bindings besides the dialogs' Ctrl+P/N: second keys for the Pi actions the prompt's
 *  Emacs keys take (Ctrl+P models, Ctrl+T thinking, Ctrl+G the external editor). */
const EMACS_APP = {
  "app.model.cycleForward": ["ctrl+p", "alt+m"], "app.model.cycleBackward": ["shift+ctrl+p", "shift+alt+m"],
  "app.thinking.toggle": ["ctrl+t", "alt+h"], "app.editor.external": ["ctrl+g", "alt+e"],
};

test("Pi's own dialogs get Ctrl+N/P in Emacs and Vim; Standard takes out only what COS added; the person's keys stay", async () => {
  const pikeys: any = await import(join(repo, "pi-agent/extensions/options/pikeys.ts"));
  const keys = join(dir, "keybindings.json"), added = join(dir, "keys-added.json");
  const read = (f: string) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined);
  assert.equal(pikeys.applyPiKeys("emacs", keys, added), true);
  assert.deepEqual(read(keys), { "tui.select.up": ["up", "ctrl+p"], "tui.select.down": ["down", "ctrl+n"], ...EMACS_APP });
  assert.equal(pikeys.applyPiKeys("vim", keys, added), true);              // Vim has the dialogs' keys only
  assert.deepEqual(read(keys), { "tui.select.up": ["up", "ctrl+p"], "tui.select.down": ["down", "ctrl+n"] });
  assert.equal(pikeys.applyPiKeys("vim", keys, added), false);             // the same keys: Pi has nothing to reload
  assert.equal(pikeys.applyPiKeys("standard", keys, added), true);
  assert.equal(read(keys), undefined);                                     // back to Pi's defaults: no file at all
  assert.equal(read(added), undefined);
  writeFileSync(keys, JSON.stringify({ "tui.select.up": ["up", "k"], "app.thinking.cycle": "ctrl+y" }));
  pikeys.applyPiKeys("emacs", keys, added);
  assert.deepEqual(read(keys), { "tui.select.up": ["up", "k", "ctrl+p"], "app.thinking.cycle": "ctrl+y", "tui.select.down": ["down", "ctrl+n"], ...EMACS_APP });
  pikeys.applyPiKeys("standard", keys, added);
  assert.deepEqual(read(keys), { "tui.select.up": ["up", "k"], "app.thinking.cycle": "ctrl+y" });
  writeFileSync(keys, JSON.stringify({ "tui.select.up": ["up", "ctrl+p"] }));   // the person's own Ctrl+P
  pikeys.applyPiKeys("vim", keys, added);
  pikeys.applyPiKeys("standard", keys, added);
  assert.deepEqual(read(keys), { "tui.select.up": ["up", "ctrl+p"] });
});

// ---- the wiring, with COS's Pi ----
/** Options wired to a fake Pi in the TUI: what it set up, and a way to type into its editor. */
async function wired(slash = false) {
  const logic: any = await import(join(ext, "options/logic.ts"));
  const tuiLib: any = await import(join(tuiDir, "dist/index.js"));
  const from = fresh();
  if (slash) writeFileSync(from.file, JSON.stringify({ "interface.slashSettings": true }));
  const bus = new Map<string, Array<(d: any) => void>>();
  const handlers = new Map<string, (e: any, ctx: any) => any>();
  const cmds = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const pi = {
    on: (e: string, h: any) => handlers.set(e, h),
    events: { on: (c: string, h: any) => bus.set(c, [...(bus.get(c) ?? []), h]), emit: (c: string, d: any) => (bus.get(c) ?? []).forEach((h) => h(d)) },
    registerCommand: (name: string, spec: any) => cmds.set(name, spec),
    registerShortcut: (key: string, spec: any) => shortcuts.set(key, spec),
  };
  const opened: any[] = [];
  const notes: string[] = [];
  const setup: any = {};
  const ctx = {
    mode: "tui", hasUI: true, model: { provider: "local", id: "qwen3.5-4b-uabl" },
    ui: {
      notify: (m: string) => notes.push(m),
      custom: async (factory: any) => { opened.push(factory); return undefined; },   // the menu, closed at once
      select: async () => undefined,
      setEditorComponent: (f: any) => { setup.editor = f; },
      setWidget: (key: string, f: any, o: any) => { setup.widget = [key, f, o]; },
      addAutocompleteProvider: (f: any) => { setup.autocomplete = f; },
    },
  };
  logic.wire(pi, { from, piSettings: join(dir, `pi-${n}.json`), usedFile: join(dir, `used-${n}`), settingsLook: () => undefined,
    keysFile: join(dir, `keys-${n}.json`), keysAddedFile: join(dir, `keys-added-${n}.json`) });
  pi.events.emit("cos:options-page", { id: "lookup.sources", page: () => ({ id: "lookup.sources", title: "Sources", rows: () => [] }), chip: () => "Sources 3/4" });
  await handlers.get("session_start")!({}, ctx);
  const kb = new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS);
  tuiLib.setKeybindings(kb);
  const theme = { borderColor: (s: string) => s, selectList: {} };
  const editor = setup.editor({ requestRender: () => undefined, terminal: { rows: 30, columns: 80 } }, theme, kb);
  const submitted: string[] = [];
  editor.onSubmit = (t: string) => submitted.push(t);
  const type = (...keys: string[]) => keys.forEach((k) => editor.handleInput(k));
  const barLine = () => setup.widget[1]({ requestRender: () => undefined }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }).render(100)[0];
  return { logic, pi, ctx, setup, editor, type, submitted, opened, notes, cmds, shortcuts, barLine, from };
}

test("in the TUI: the bar under the prompt with its chips, ↓ then Enter opens Options, and the first-run hint goes", { skip }, async () => {
  const w = await wired();
  assert.equal(w.setup.widget[0], "cos-options");
  assert.deepEqual(w.setup.widget[2], { placement: "belowEditor" });
  assert.match(w.barLine(), /⚙ Options .*Skynet · auto .*Sources 3\/4 .*↓ to reach Options/);
  w.pi.events.emit("cos:mode", { mode: "research" });
  assert.match(w.barLine(), /Skynet · research/);
  w.type("\x1b[B");
  assert.match(w.barLine(), /←→ choose/);
  w.type("\r");
  await new Promise((r) => setImmediate(r));
  assert.equal(w.opened.length, 1);
  assert.match(w.barLine(), /↓ options · alt\+o/);
  assert.ok(w.shortcuts.has("alt+o"));
});

test("a settings command typed while they are off opens its page (with a hint when it had words); on, it is submitted", { skip }, async () => {
  const w = await wired();
  w.type(..."/mode", "\r");
  w.type(..."/source disable wikipedia", "\r");
  w.type(..."/research why", "\r");
  await new Promise((r) => setImmediate(r));
  assert.equal(w.opened.length, 2);
  assert.match(w.notes.at(-1)!, /\/source disable wikipedia opened its Options page/);
  assert.deepEqual(w.submitted, ["/research why"]);
  const on = await wired(true);
  on.type(..."/mode", "\r");
  assert.deepEqual(on.submitted, ["/mode"]);
  assert.equal(on.opened.length, 0);
});

test("outside the TUI, /options shows the same pages in Pi's select dialog", { skip }, async () => {
  const w = await wired();
  const titles: string[] = [];
  await w.cmds.get("options").handler("", { mode: "rpc", ui: { select: async (t: string, o: string[]) => { titles.push(`${t}: ${o.join(", ")}`); return undefined; }, notify: () => undefined } });
  assert.match(titles[0], /^Options: Assistant & modes, Lookup & sources, Models & server, Training & evaluation, Memory & keepsakes, Interface, Reset everything$/);
});

test("COS started with COS_OPTIONS_PAGE opens Options at that page once (the desktop panel's way to its pages)", { skip }, async () => {
  process.env.COS_OPTIONS_PAGE = "lookup.sources";
  const w = await wired();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.opened.length, 1);
  assert.equal(process.env.COS_OPTIONS_PAGE, undefined);          // what COS starts does not open it again
  const again = await wired();
  await new Promise((r) => setImmediate(r));
  assert.equal(again.opened.length, 0);
});

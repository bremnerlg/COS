// The system prompt and the tool list must be the same in every request of a session: Pi's local provider rewrites
// the head of the prompt when either changes, and the hybrid model then reads the whole conversation again.
// This runs the extensions that touch the prompt (cartridges, skills-on-demand, memory, loop-guard, notes-first, persona)
// together in one fake Pi, chaining before_agent_start the way Pi does, through mode changes, skill triggers,
// /remember and guard trips.
// Run: node --test tests/prompt_stability.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "prompt-stability-"));
type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const commands = new Map<string, any>();
const listeners = new Map<string, Array<(d: unknown) => void>>();
const notes: any[] = [];
let toolListChanges = 0;
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  registerCommand: (n: string, c: any) => commands.set(n, c),
  registerTool: () => {},
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  sendMessage: (m: any) => notes.push(m),
  sendUserMessage: () => {},
  events: {
    on: (n: string, f: (d: unknown) => void) => listeners.set(n, [...(listeners.get(n) ?? []), f]),
    emit: (n: string, d: unknown) => (listeners.get(n) ?? []).forEach((f) => f(d)),
  },
  getActiveTools: () => ["read", "bash", "lookup", "kb_search"],
  getAllTools: () => [],
  setActiveTools: () => { toolListChanges += 1; },
};
const ui = { notify: () => {}, setStatus: () => {} };
const ctx = { cwd: home, ui, model: { id: "qwen3.5-4b-uabl", contextWindow: 49_152, maxTokens: 8192 }, getSystemPrompt: () => "",
  sessionManager: { getSessionId: () => "s" } };
const BASE =
  "You work on this computer through the tools you are given.\n\n<project_context>\nrules\n</project_context>\n\n<skills>\n" +
  "<available_skills>\n  <skill>\n    <name>omarchy</name>\n    <description>Desktop. Triggers: Hyprland, keybindings.</description>\n" +
  "    <location>/s/omarchy/SKILL.md</location>\n  </skill>\n</available_skills>\n</skills>\n\n<cwd>\n/home/u\n</cwd>";

/** one user prompt through every before_agent_start handler, chained like Pi does; the prompt and messages it yields */
async function prompt(text: string) {
  let systemPrompt = BASE;
  const messages: any[] = [];
  for (const h of handlers.get("before_agent_start") ?? []) {
    const r = await h({ type: "before_agent_start", messageType: "user", prompt: text, systemPrompt }, ctx);
    if (r?.systemPrompt) systemPrompt = r.systemPrompt;
    if (r?.message) messages.push(r.message);
  }
  return { systemPrompt, messages };
}
const call = async (toolName: string, input: Record<string, unknown>, id: string) => {
  let r: any;
  for (const h of handlers.get("tool_call") ?? []) r = (await h({ toolName, input, toolCallId: id }, ctx)) ?? r;
  return r;
};

before(async () => {
  process.env.HOME = process.env.USERPROFILE = home;      // Windows' home folder is USERPROFILE
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.CART_ROOT = join(import.meta.dirname, "..", "cartridges");
  process.env.CART_NO_CASEBOOK = "1";
  process.env.COS_REQUEST_LOG = "0";
  writeFileSync(join(home, "memory.md"), "# Persistent Memory\n- The user's board is an ESP32-C3.\n");
  for (const m of ["cartridges", "skills-on-demand", "memory", "loop-guard", "notes-first", "persona/index"]) {
    const mod = await import(`../pi-agent/extensions/${m}.ts`);
    (mod.default as unknown as (api: typeof pi) => void)(pi);
  }
  for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
});

after(() => rmSync(home, { recursive: true, force: true }));

test("the system prompt is identical across mode changes, skill triggers, /remember and guard trips", async () => {
  const first = await prompt("Who was Ada Lovelace?");
  assert.ok(first.systemPrompt.includes("<memory>\n# Persistent Memory\n- The user's board is an ESP32-C3.\n</memory>"));
  assert.match(first.systemPrompt, /<\/memory>\n\nThis session started on \w+day, \d{1,2} \w+ \d{4} \(time zone [^)]+\)\./);
  assert.ok(!first.systemPrompt.includes("<skills>"));
  const seen = [first.systemPrompt];
  seen.push((await prompt("Write a C function for the ESP32 that toggles GPIO 2")).systemPrompt);   // coding + c99
  const skill = await prompt("Change my Hyprland keybindings");                                       // a skill note
  assert.ok(skill.messages.some((m) => m.customType === "skill-note"));
  seen.push(skill.systemPrompt);
  await commands.get("remember").handler("Prefers Intel syntax", { ui });
  assert.equal(notes.at(-1).customType, "memory-note");
  seen.push((await prompt("Evaluate the integral of x^2")).systemPrompt);                            // math
  await commands.get("mode").handler("research", { ui });
  seen.push((await prompt("Brainstorm a name for a robot")).systemPrompt);                           // pinned research
  for (const p of seen) assert.equal(p, first.systemPrompt);
});

test("guard trips block calls instead of changing the tool list", async () => {
  await prompt("Who was Ada Lovelace?");
  for (const h of listeners.get("cos:mode") ?? []) h({ mode: "quick", searchCap: 1 });
  assert.equal(await call("lookup", { question: "Ada Lovelace birth year" }, "a"), undefined);
  assert.equal((await call("lookup", { question: "Charles Babbage engine" }, "b")).block, true);
  assert.equal((await call("kb_search", { query: "analytical engine notes" }, "c")).block, true);
  assert.equal(toolListChanges, 0);
});

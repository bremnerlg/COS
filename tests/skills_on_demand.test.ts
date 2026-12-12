// Tests for pi-agent/extensions/skills-on-demand.ts: the real extension and a fake Pi.
// Run: node --test tests/skills_on_demand.test.ts
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { keepSkills, mentions, skillPhrases } from "../pi-agent/extensions/skills-on-demand.ts";

const skill = (name: string, description: string) =>
  `  <skill>\n    <name>${name}</name>\n    <description>${description}\n</description>\n    <location>/skills/${name}/SKILL.md</location>\n  </skill>\n`;
const PROMPT =
  "You are a coding assistant.\n\n<project_context>\nrules\n</project_context>\n\n<skills>\nThe following skills provide specialized instructions.\n\n<available_skills>\n" +
  skill("desk-make-theme", "Make a theme for the desktop. Triggers: make a theme, color scheme, palette.") +
  skill("desk-diagnose-crash", "Why a program crashed. Triggers: crash, segfault, core dump, &quot;why did X crash&quot;.") +
  skill("dictation", "Configure voice typing. Triggers: push to talk, voice typing.") +
  "</available_skills>\n</skills>\n\n<cwd>\n/home/u\n</cwd>";

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const pi = { on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]) };
const run = async (prompt: string) => {
  let r: any;
  for (const h of handlers.get("before_agent_start") ?? []) r = await h({ type: "before_agent_start", messageType: "user", prompt, systemPrompt: PROMPT }, {});
  return r?.systemPrompt ?? PROMPT;
};

before(async () => {
  const mod = await import("../pi-agent/extensions/skills-on-demand.ts");
  (mod.default as unknown as (api: typeof pi) => void)(pi);
  for (const h of handlers.get("session_start") ?? []) await h({}, {});
});

test("phrases come from the Triggers list and the name", () => {
  assert.deepEqual(skillPhrases("desk-diagnose-crash", "Why. Triggers: crash, core dump, &quot;why did X crash&quot;."),
    ["crash", "core dump", "why did x crash", "desk", "desk-diagnose-crash"]);
  assert.ok(mentions("My app keeps getting a segfault!", "segfault"));
  assert.ok(!mentions("crashed", "crash"));                   // whole words only
});

test("no skill is listed until a prompt asks for one; other sections stay as they were", async () => {
  const out = await run("What is Ohm's law?");
  assert.ok(!out.includes("<skills>"));
  assert.ok(out.includes("<project_context>\nrules\n</project_context>\n\n<cwd>"));
});

test("a matching prompt lists that skill only, and it stays listed for the session", async () => {
  let out = await run("Make a theme with a warm palette");
  assert.ok(out.includes("<name>desk-make-theme</name>"));
  assert.ok(!out.includes("desk-diagnose-crash") && !out.includes("<name>dictation</name>"));
  out = await run("Thanks. Now what is 2 + 2?");
  assert.ok(out.includes("<name>desk-make-theme</name>"));
});

test("keepSkills leaves the prompt untouched when every skill is wanted", () => {
  assert.equal(keepSkills(PROMPT, new Set(["desk-make-theme", "desk-diagnose-crash", "dictation"])), PROMPT);
});

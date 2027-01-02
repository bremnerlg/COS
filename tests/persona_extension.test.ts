// Tests for pi-agent/extensions/persona/: the real extension and a fake Pi.
// Run: node --test tests/persona_extension.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "persona-"));
process.env.COS_AGENT_FILE = join(dir, "agent.json");
const { BEGIN, END, PERSONA_BEGIN, PERSONA_END, placeRules, reminderOf } = await import("../pi-agent/extensions/persona/index.ts");
const { DEFAULT_STYLE, loadIdentity } = await import("../pi-agent/extensions/persona/identity.ts");

const agents = (own: string) =>
  `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/home/u/.pi/agent/AGENTS.md">\n` +
  `${BEGIN}\n# About the user\nWrites C99.\n${END}\n${own}\n</project_instructions>\n</project_context>`;
const PROMPT = (own: string) => `You are a coding assistant.\n\n<tools>\n- read\n</tools>\n\n${agents(own)}\n\n<cwd>\n/home/u\n</cwd>`;
const RULES = "# Personality\nYou are AM. Address the user as \"Sir\".\nThe last line of every reply is: Sir.\nReminder: you are AM; the last line of your reply is \"Sir.\"";

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const commands = new Map<string, { handler: (args: string, ctx: any) => any }>();
const notes: string[] = [];
const emitted: Array<[string, any]> = [];
const inputs: string[] = [];                                                    // the answers the input dialog gives
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  registerCommand: (n: string, o: any) => commands.set(n, o),
  events: { emit: (channel: string, data: any) => { emitted.push([channel, data]); } },
};
const ctx = { model: { id: "qwen3.5-4b-uabl" }, ui: { notify: (m: string) => notes.push(m), input: async () => inputs.shift() },
  modelRegistry: { getAvailable: () => [{ id: "qwen3.5-4b" }, { id: "qwen3.5-4b-uabl" }, { id: "qwen3.5-4b-uabl" }] } };
const emit = async (e: string, event: any) => {
  let r: any;
  for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, ctx);
  return r;
};

after(() => rmSync(dir, { recursive: true, force: true }));

before(async () => {
  const mod = await import("../pi-agent/extensions/persona/index.ts");
  (mod.default as unknown as (api: typeof pi) => void)(pi);
});

test("the user's rules leave AGENTS.md and come last, after every other section", () => {
  const { prompt, rules } = placeRules(PROMPT(RULES));
  assert.equal(rules, RULES);
  assert.ok(prompt.includes(`<project_instructions path="/home/u/.pi/agent/AGENTS.md">\n# About the user\nWrites C99.\n</project_instructions>`));
  assert.ok(!prompt.includes(BEGIN) && !prompt.includes(END));
  assert.ok(prompt.endsWith(`${RULES}\n</user_rules>`));
  assert.ok(prompt.indexOf("<cwd>") < prompt.indexOf("<user_rules>"));
});

test("a file without the markers, or without rules of the user's, is left as it is", () => {
  const plain = "x\n\n<project_context>\n<project_instructions path=\"/a/AGENTS.md\">\n# Rules\nBe brief.\n</project_instructions>\n</project_context>";
  assert.deepEqual(placeRules(plain), { prompt: plain, rules: "" });
  const { prompt, rules } = placeRules(PROMPT(""));
  assert.equal(rules, "");
  assert.ok(!prompt.includes("<user_rules>"));
});

test("the Reminder: line is appended to every user message, identically on every request", async () => {
  const r = await emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: PROMPT(RULES) });
  assert.ok(r.systemPrompt.endsWith("</user_rules>"));
  const messages = () => [
    { role: "user", content: [{ type: "text", text: "First question" }] },
    { role: "assistant", content: [{ type: "text", text: "Answer.\n\nSir." }] },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "file" }] },
    { role: "user", content: "Second question" },
  ];
  const a = (await emit("context", { messages: messages() })).messages;
  const b = (await emit("context", { messages: messages() })).messages;
  assert.deepEqual(a, b);
  const tail = `\n\n(${reminderOf(RULES)})`;
  assert.equal(a[0].content[0].text, "First question" + tail);
  assert.equal(a[3].content, "Second question" + tail);
  assert.deepEqual(a[1], messages()[1]);
  assert.deepEqual(a[2], messages()[2]);
});

test("without a Reminder: line, messages are not touched", async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: PROMPT("# Style\nBe formal.") });
  assert.equal(await emit("context", { messages: [{ role: "user", content: "q" }] }), undefined);
});

test("the identity comes before the user's rules: the name it answers to, and a style only when one is set", () => {
  assert.equal(DEFAULT_STYLE, "");
  const { prompt } = placeRules(PROMPT(RULES), { name: "Skynet", style: DEFAULT_STYLE, aliases: [] });
  assert.ok(prompt.includes("<identity>\nYour name is Skynet: a message addressed to Skynet is addressed to you.\n</identity>"));
  assert.ok(prompt.indexOf("<identity>") < prompt.indexOf("<user_rules>"));
  assert.match(placeRules(PROMPT(""), { name: "C3P0", style: DEFAULT_STYLE, aliases: ["Seethreepeeoh", "Protocol"] }).prompt, /Your name is C3P0 \(also called Seethreepeeoh or Protocol\):/);
  assert.ok(!placeRules(PROMPT(""), { name: "", style: DEFAULT_STYLE, aliases: [] }).prompt.includes("<identity>"));
  const styled = placeRules(PROMPT(""), { name: "", style: "Write in British English.", aliases: [] }).prompt;
  assert.ok(styled.endsWith("<identity>\nWrite in British English.\n</identity>"));
});

test("each model has its own name; /name renames the one in use and keeps the others", async () => {
  assert.deepEqual(loadIdentity("qwen3.5-4b"), { name: "C3P0", style: DEFAULT_STYLE, aliases: ["Seethreepeeoh", "Protocol", "C-3PO", "Threepio"] });
  assert.equal(loadIdentity("qwen3.5-4b-fast").name, "WALL-E");
  assert.equal(loadIdentity("qwen3.5-4b-abl").name, "COS");
  const name = commands.get("name")!;
  await name.handler("", ctx);                                                  // alone: the Assistant names page
  assert.deepEqual(emitted.at(-1), ["cos:options-open", { id: "assistant.names", ctx }]);
  await name.handler("Sky<net>", ctx); assert.match(notes.at(-1)!, /letters, digits/);
  await name.handler("Mother", ctx); assert.equal(notes.at(-1), "my name is now Mother");
  assert.deepEqual(JSON.parse(readFileSync(process.env.COS_AGENT_FILE!, "utf8")), { names: { "qwen3.5-4b-uabl": "Mother" } });
  assert.equal(loadIdentity("qwen3.5-4b").name, "C3P0");
  assert.deepEqual(loadIdentity("qwen3.5-4b-uabl").aliases, []);                 // a renamed model drops the old aliases
  const r = await emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: PROMPT("") });
  assert.match(r.systemPrompt, /Your name is Mother:/);
  await name.handler("Skynet", ctx);
});

test("the Assistant names page lists each assistant once with its name; Enter asks for a new one, checked", async () => {
  await emit("session_start", {});
  const offer = emitted.find(([c]) => c === "cos:options-page")![1];
  assert.equal(offer.id, "assistant.names");
  const page = offer.page(ctx);
  const rows = () => page.rows();
  assert.deepEqual(rows().map((r: any) => [r.label, r.value]), [["qwen3.5-4b", "C3P0"], ["qwen3.5-4b-uabl", "Skynet"]]);
  assert.match(rows()[1].help, /^in use/);
  inputs.push("Bad<name>");
  await rows()[0].run();
  assert.match(notes.at(-1)!, /letters, digits/);
  inputs.push("Robbie");
  await rows()[0].run();
  assert.equal(rows()[0].value, "Robbie");
  inputs.push("C3P0");
  await rows()[0].run();
});

test("the persona section inside the block counts as the user's own rules: it moves to the end, before the rules below", () => {
  const body = `${PERSONA_BEGIN} mine -->\n# Identity\nYou are AM.\n${PERSONA_END}\n# About the user\nWrites C99.`;
  const prompt = PROMPT("Own rule below.").replace("# About the user\nWrites C99.", body);
  const { prompt: out, rules } = placeRules(prompt);
  assert.equal(rules, "# Identity\nYou are AM.\n\nOwn rule below.");
  assert.ok(!out.includes(PERSONA_BEGIN) && !out.includes(PERSONA_END));
  assert.ok(out.indexOf("Writes C99.") < out.indexOf("<user_rules>"));
  assert.ok(out.trimEnd().endsWith("Own rule below.\n</user_rules>"));
});

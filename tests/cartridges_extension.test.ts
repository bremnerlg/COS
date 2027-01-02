// Integration tests for pi-agent/extensions/cartridges.ts: the real extension with the repository's real mode and pack
// definitions (cartridges/), and a fake Pi (events, commands, context).
// Run: node --test tests/cartridges_extension.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "cart-ext-"));
const requestLog = join(home, "requests.jsonl");

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const commands = new Map<string, any>();
const emitted: Array<{ name: string; data: any }> = [];
const sentPrompts: string[] = [];
const sentNotes: Array<{ message: any; options: any }> = [];
const execCalls: string[][] = [];
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  registerCommand: (n: string, c: any) => commands.set(n, c),
  exec: async (cmd: string, args: string[] = []) => { execCalls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; },
  sendUserMessage: (text: string) => sentPrompts.push(text),
  sendMessage: (message: any, options: any) => sentNotes.push({ message, options }),
  events: { emit: (name: string, data: any) => emitted.push({ name, data }), on: () => {} },
};
let systemPrompt = "";
const status = new Map<string, string | undefined>();
const ctx = (model: Record<string, unknown> | undefined) => ({
  model, cwd: home, ui: { notify: () => {}, setStatus: (k: string, v: string | undefined) => status.set(k, v) },
  getSystemPrompt: () => systemPrompt, sessionManager: { getSessionId: () => "session-1" },
});
const local = { id: "qwen3.5-4b-uabl", contextWindow: 10_000, maxTokens: 8192 };
const emit = async (e: string, event: any = {}, model: Record<string, unknown> | undefined = local) => {
  let r: any;
  for (const h of handlers.get(e) ?? []) r = (await h({ type: e, ...event }, ctx(model))) ?? r;   // Pi keeps a changed value
  return r;
};
const ask = (prompt: string) => emit("before_agent_start", { messageType: "user", prompt });
const tools = [{ type: "function", function: { name: "read" } }];
const kwargs = { enable_thinking: true, preserve_thinking: true };
const userTurn = [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
const afterTool = [...userTurn, { role: "assistant", content: "" }, { role: "tool", content: "out" }];
const request = (messages = userTurn, extra: Record<string, unknown> = {}) =>
  emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 25, tools, messages, chat_template_kwargs: kwargs, ...extra } });

before(async () => {
  process.env.HOME = home;
  process.env.XDG_STATE_HOME = join(home, ".local/state");
  process.env.CART_ROOT = join(import.meta.dirname, "..", "cartridges");
  process.env.COS_SETTINGS_FILE = join(home, "settings.json");                 // its own, as CI runs each file alone
  process.env.CART_NO_CASEBOOK = "1";
  process.env.COS_REQUEST_LOG = requestLog;
  const mod = await import("../pi-agent/extensions/cartridges.ts");
  (mod.default as unknown as (api: typeof pi) => void)(pi);
  await emit("session_start", {}, undefined);
});

after(() => rmSync(home, { recursive: true, force: true }));

test("an agent turn to the local model asks for the model's full output limit", async () => {
  await emit("session_start", {}, undefined);
  assert.equal((await request()).max_tokens, 8192);
});

test("other providers are left alone, and a summary request runs with thinking off", async () => {
  assert.equal(await emit("before_provider_request", { payload: { model: "gpt-x", max_tokens: 25, tools } }), undefined);
  const summary = await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 25, chat_template_kwargs: kwargs } });
  assert.equal(summary.chat_template_kwargs.enable_thinking, false);
  assert.equal(summary.chat_template_kwargs.preserve_thinking, true);
  assert.equal(summary.max_tokens, 25);
});

test("tuned model requests disable prompt caching and thinking, including summaries", async () => {
  const stateDir = join(home, ".local/state/qwen-server");
  const deployedFile = join(home, ".local/share/cos/training/deployed.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, ".local/share/cos/training"), { recursive: true });
  writeFileSync(join(stateDir, "profile"), "abl\n");
  writeFileSync(deployedFile, JSON.stringify({ entries: [{ id: "qwen3.5-4b-abl-tuned-terse", profile: "tuned-terse" }] }));
  try {
    const payload = (extra: Record<string, unknown>) =>
      emit("before_provider_request", { payload: { model: "qwen3.5-4b-abl-tuned-terse", max_tokens: 25,
        tools, messages: userTurn, chat_template_kwargs: kwargs, ...extra } });
    assert.equal((await payload({})).cache_prompt, false);
    const summary = await emit("before_provider_request", { payload: { model: "qwen3.5-4b-abl-tuned-terse", max_tokens: 25, chat_template_kwargs: kwargs } });
    assert.equal(summary.cache_prompt, false);
    const bareSummary = await emit("before_provider_request", { payload: { model: "qwen3.5-4b-abl-tuned-terse", max_tokens: 25 } });
    assert.equal(bareSummary.cache_prompt, false);
    assert.equal((await request()).cache_prompt, undefined);          // base profiles still use the prompt cache
    await ask("Research the history of the transistor in depth");     // research mode thinks before its first step
    const base = await request();
    assert.equal(base.chat_template_kwargs.enable_thinking, true);
    const tunedTurn = await payload({});                               // an adapter learned replies without thinking
    assert.equal(tunedTurn.chat_template_kwargs.enable_thinking, false);
    assert.equal(tunedTurn.chat_template_kwargs.preserve_thinking, true);
    assert.equal(tunedTurn.thinking_budget_tokens, undefined);
    assert.equal(bareSummary.chat_template_kwargs.enable_thinking, false);
    writeFileSync(join(stateDir, "profile"), "tuned-candidate\n");    // COS_KEEP_PROFILE evaluation of a candidate
    assert.equal((await request()).cache_prompt, false);
  } finally {
    rmSync(join(stateDir, "profile"), { force: true });
    rmSync(deployedFile, { force: true });
  }
});

test("quick mode: no thinking on any step, focused sampling, short replies", async () => {
  await emit("session_start", {}, undefined);
  await ask("Who was Ada Lovelace?");
  for (const messages of [userTurn, afterTool]) {
    const r = await request(messages);
    assert.equal(r.chat_template_kwargs.enable_thinking, false);
    assert.equal(r.thinking_budget_tokens, undefined);
    assert.equal(r.temperature, 0.3);
    assert.equal(r.max_tokens, 1024);
  }
});

test("math mode: a long first think, a short one after a tool, a longer one after a failed tool", async () => {
  await ask("Evaluate the integral of x^2 from 0 to 1");
  assert.equal((await request()).thinking_budget_tokens, 3072);
  await emit("tool_call", {});
  await emit("tool_result", { toolName: "pyrun", content: [{ type: "text", text: "1/3" }], input: {} });
  assert.equal((await request(afterTool)).thinking_budget_tokens, 512);
  await emit("tool_call", {});
  await emit("tool_result", { toolName: "pyrun", isError: true, content: [{ type: "text", text: "Traceback" }], input: {} });
  assert.equal((await request(afterTool)).thinking_budget_tokens, 1024);
  assert.equal((await request(afterTool)).chat_template_kwargs.enable_thinking, true);
});

test("coding mode thinks first and decides the next step after a tool result without thinking", async () => {
  await ask("Write a Python function that reverses a linked list");
  assert.equal((await request()).thinking_budget_tokens, 2048);
  await emit("tool_call", {});
  await emit("tool_result", { toolName: "bash", content: [{ type: "text", text: "ok" }], input: {} });
  const r = await request(afterTool);
  assert.equal(r.chat_template_kwargs.enable_thinking, false);
  assert.equal(r.thinking_budget_tokens, undefined);
});

test("design mode samples at a higher temperature; Pi's thinking level off always wins", async () => {
  await ask("Brainstorm some ideas for a name for my bakery");
  const r = await request();
  assert.equal(r.temperature, 1.0);
  assert.equal(r.presence_penalty, 1.0);
  const off = await request(userTurn, { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } });
  assert.equal(off.chat_template_kwargs.enable_thinking, false);
  assert.equal(off.thinking_budget_tokens, undefined);
});

test("a mode's notes are sent once per session as a hidden note; a later change back gets a one-line reminder", async () => {
  await emit("session_start", {}, undefined);
  const first = await ask("Evaluate the integral of x^2");
  assert.equal(first.message.customType, "cartridge-doctrine");
  assert.equal(first.message.display, false);
  assert.match(first.message.content, /^\[Mode: mathematics/);
  assert.equal(await ask("and from 0 to 1?"), undefined);                        // same mode: nothing new
  assert.match((await ask("Brainstorm a story about a robot")).message.content, /^\[Mode: design/);
  assert.equal((await ask("Now solve the integral of sin x")).message.content, "[Mode: math again: follow its instructions above.]");
  await emit("session_compact", {});
  assert.match((await ask("Now solve the integral of cos x")).message.content, /^\[Mode: mathematics/);
});

test("a language pack's notes come with the mode's, and the status line names both", async () => {
  await emit("session_start", {}, undefined);
  const r = await ask("Write a C function for the ESP32 that toggles a GPIO pin");
  assert.match(r.message.content, /^\[Mode: coding/);
  assert.match(r.message.content, /\[Notes for C99 \+ embedded/);
  assert.equal(status.get("cos-mode"), "mode: coding · c99");
});

test("a sticky mode carries over to a follow-up that matches nothing; quick does not stay", async () => {
  await emit("session_start", {}, undefined);
  await ask("Evaluate the integral of x^2");
  await ask("and what about from 0 to 2?");
  assert.equal(status.get("cos-mode"), "mode: math");
  await ask("briefly, who was Euler?");                                           // explicit quick words leave it
  assert.equal(status.get("cos-mode"), "mode: quick");
  await ask("thanks, any tips for a manicure?");
  assert.equal(status.get("cos-mode"), "mode: quick");
});

test("a desktop command loads the desktop notes in quick mode; one shared word in a question does not", async () => {
  await emit("session_start", {}, undefined);
  const d = await ask("turn the volume up a bit");
  assert.match(d.message.content, /\[Notes for desktop\]/);
  assert.equal(status.get("cos-mode"), "mode: quick · desktop");
  await emit("session_start", {}, undefined);
  const q = await ask("Who was the first person to google something?");
  assert.doesNotMatch(q.message.content, /Notes for desktop/);
});

test("/mode pins a mode for every prompt until /mode auto; /code applies to one prompt", async () => {
  await emit("session_start", {}, undefined);
  const c = { ui: { notify: () => {}, setStatus: (k: string, v: string | undefined) => status.set(k, v) } };
  await commands.get("mode").handler("research", c);
  await ask("Who was Ada Lovelace?");
  assert.equal(status.get("cos-mode"), "mode: research (pinned)");
  assert.equal((await request()).thinking_budget_tokens, 4096);
  await commands.get("mode").handler("auto", c);
  await commands.get("code").handler("Who was Ada Lovelace?", c);
  assert.equal(sentPrompts.at(-1), "Who was Ada Lovelace?");
  await ask(sentPrompts.at(-1)!);
  assert.equal(status.get("cos-mode"), "mode: coding");
  await ask("Who was Alan Turing?");
  assert.equal(status.get("cos-mode"), "mode: quick");
});

test("training is not a mode: no /train one-shot here, and /mode train is refused", async () => {
  await emit("session_start", {}, undefined);
  const notes: string[] = [];
  const c = { isIdle: () => true, ui: { notify: (m: string) => notes.push(m), setStatus: (k: string, v: string | undefined) => status.set(k, v) } };
  assert.equal(commands.get("train"), undefined);                      // the training extension owns /train
  await commands.get("mode").handler("train", c);
  assert.equal(notes.at(-1), "mode: quick, research, design, math, code or auto");
});

test("a one-shot command while COS answers is refused, and the next prompt is routed as usual", async () => {
  await emit("session_start", {}, undefined);
  const notes: string[] = [];
  const busy = { isIdle: () => false, ui: { notify: (m: string) => notes.push(m), setStatus: () => {} } };
  const n = sentPrompts.length;
  await commands.get("code").handler("Who was Ada Lovelace?", busy);
  assert.equal(sentPrompts.length, n);
  assert.match(notes.at(-1)!, /still answering/);
  await ask("Who was Alan Turing?");
  assert.equal(status.get("cos-mode"), "mode: quick");
});

test("COS_MODE pins a mode for the session (cos-job's json runs); an unknown name pins nothing", async () => {
  process.env.COS_MODE = "research";
  await emit("session_start", {}, undefined);
  await ask("Who was Ada Lovelace?");
  assert.equal(status.get("cos-mode"), "mode: research (pinned)");
  process.env.COS_MODE = "nonsense";
  await emit("session_start", {}, undefined);
  await ask("Who was Ada Lovelace?");
  assert.equal(status.get("cos-mode"), "mode: quick");
  delete process.env.COS_MODE;
});

test("each prompt tells loop-guard and training the mode, its search cap and packs", async () => {
  await emit("session_start", {}, undefined);
  await ask("Who was Ada Lovelace?");
  assert.deepEqual(emitted.at(-1), { name: "cos:mode", data: { mode: "quick", searchCap: 2, packs: [], queued: false } });
  await ask("Research the history of the transistor in depth, with sources");
  assert.deepEqual(emitted.at(-1), { name: "cos:mode", data: { mode: "research", searchCap: 30, packs: ["electronics"], queued: false } });
});

test("a prompt typed while COS answers gets its own mode and notes, and each prompt its own notebook note", async () => {
  const books = join(home, "books-queued");
  mkdirSync(books, { recursive: true }); mkdirSync(join(home, ".config/cos"), { recursive: true });
  writeFileSync(join(home, ".config/cos/env"), `LOOKUP_BOOKS="${books}"\n`);
  let clock = 1_000;
  const msgOf = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: clock++ });
  const userMsg = (text: string) => emit("message_start", { message: msgOf(text) });
  const answer = (text: string) => emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }] } });
  delete process.env.CART_NO_CASEBOOK;
  try {
    await emit("session_start", {}, undefined);
    sentNotes.length = 0;
    const first = await ask("Who was Ada Lovelace?");
    assert.match(first.message.content, /\[Mode: quick/);
    await userMsg("Who was Ada Lovelace?");                                  // the run's own prompt: nothing new
    assert.equal(sentNotes.length, 0);
    await emit("tool_result", { toolName: "lookup", input: {}, content: [{ type: "text", text: "card" }] });
    await answer("A mathematician [1].\n\n[1] Ada Lovelace - https://example.org/ada");
    // typed meanwhile: Pi delivers it in the same run, with no before_agent_start
    const queuedMsg = msgOf("Write a C99 function that returns the larger of two ints");
    await emit("message_start", { message: queuedMsg });
    assert.deepEqual(emitted.at(-1), { name: "cos:mode", data: { mode: "coding", searchCap: 10, packs: ["c99"], queued: true } });
    assert.equal(status.get("cos-mode"), "mode: coding · c99");
    // its notes stand before it in the first request for it and every one after (no steered message: too late)
    assert.equal(sentNotes.length, 0);
    const history = [msgOf("Who was Ada Lovelace?"), { role: "assistant", content: [{ type: "text", text: "A mathematician." }] }, queuedMsg];
    for (const extra of [[], [{ role: "assistant", content: [] }, { role: "toolResult", content: [{ type: "text", text: "ok" }] }]]) {
      const r = await emit("context", { messages: [...history, ...extra] });
      const at = r.messages.indexOf(queuedMsg);
      assert.equal(r.messages[at - 1].customType, "cartridge-doctrine");
      assert.match(r.messages[at - 1].content, /\[Mode: coding/);
      assert.equal(r.messages.length, history.length + extra.length + 1);
    }
    // the first prompt was finished when the second one started: its note holds its own answer
    const dir = join(books, "COS notebook");
    const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 1);
    assert.match(files[0], /who-was-ada-lovelace\.md$/);
    await answer("int max(int a, int b) { return a > b ? a : b; }");
    await emit("agent_settled", {});
    const body = readFileSync(join(dir, files[0]), "utf8");
    assert.match(body, /A mathematician/);
    assert.ok(!body.includes("int max"), "the second prompt's answer is not filed under the first question");
    assert.equal(readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".md")).length, 1);
    // the next run starts normally: its own prompt is not taken for a queued one
    sentNotes.length = 0;
    await ask("Who painted the Mona Lisa?");
    await userMsg("Who painted the Mona Lisa?");
    assert.equal(sentNotes.length, 0);
    assert.equal(emitted.at(-1)?.data.queued, false);
  } finally {
    process.env.CART_NO_CASEBOOK = "1";
  }
});

test("every request is logged with its purpose, mode and a hash of tools and system message", async () => {
  await ask("Evaluate the integral of x^2");
  await request();
  await request(afterTool);
  await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 25, messages: userTurn } });
  const lines = readFileSync(requestLog, "utf8").trim().split("\n").slice(-3).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.purpose), ["turn", "tool", "summary"]);
  assert.equal(lines[0].mode, "math");
  assert.equal(lines[0].session, "session-1");
  assert.equal(lines[0].head, lines[1].head);                       // same tools and system message: same head
  assert.notEqual(lines[0].head, lines[2].head);                    // the summary carries no tools
});

test("thinking budgets are halved on CPU and integrated-GPU tiers", async () => {
  const { thinkingFor } = await import("../pi-agent/extensions/cartridges.ts");
  const t = { first: 3072, afterTool: 512, afterError: 1024 };
  assert.equal(thinkingFor(t, "first", 1), 3072);
  assert.equal(thinkingFor(t, "afterTool", 0.5), 256);
});

test("hardware addresses in an answer must come from a tool result when a C or assembly pack is loaded", async () => {
  await ask("Write C for the ESP32 that sets the GPIO register");
  await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Write 0x3FF44004 to enable it." }] } });
  const r = await emit("agent_before_settle", { outcome: "completed", entries: [] });
  assert.match(r.entries[0].content, /0x3ff44004/);
  await ask("Evaluate the integral of x^2");
  await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "ANSWER: 1/3" }] } });
  assert.equal(await emit("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
});

const toolMsgs = (n: number, chars: number) =>
  Array.from({ length: n }, (_, i) => ({ role: "toolResult", toolName: "read", content: [{ type: "text", text: `${i} ` + "x".repeat(chars) }] }));

test("old tool output is folded only once the prompt and messages pass 60% of the window, 16 results at a time", async () => {
  systemPrompt = "s".repeat(7_000);                                  // 2,000 tokens of a 10,000-token window
  assert.equal(await emit("context", { messages: toolMsgs(24, 400) }), undefined);   // ~4,800 tokens in all
  const r = await emit("context", { messages: toolMsgs(24, 600) });                  // ~6,200 tokens
  const folded = r.messages.filter((m: any) => m.content[0].text.startsWith("[old read output folded"));
  assert.equal(folded.length, 16);
});

test("the fold decision does not depend on earlier folds (the cached prefix stays the same)", async () => {
  systemPrompt = "s".repeat(7_000);
  const a = await emit("context", { messages: toolMsgs(24, 600) });
  const b = await emit("context", { messages: toolMsgs(24, 600) });
  assert.deepEqual(a.messages, b.messages);
});

test("/temperature sets one temperature for every answer, kept across sessions, and default undoes it", async () => {
  const file = join(home, "sampling.json");
  process.env.COS_SAMPLING_FILE = file;
  const mod = await import("../pi-agent/extensions/cartridges.ts?temperature");
  const cmds = new Map<string, any>();
  const notes: string[] = [];
  const handlers2 = new Map<string, Handler[]>();
  (mod.default as any)({ ...pi, on: (e: string, h: Handler) => handlers2.set(e, [...(handlers2.get(e) ?? []), h]),
    registerCommand: (n: string, c: any) => cmds.set(n, c) });
  const t = cmds.get("temperature");
  const temperature = async () => {
    let r: any;
    for (const h of handlers2.get("before_provider_request") ?? [])
      r = await h({ payload: { model: "qwen3.5-4b-uabl", messages: userTurn, max_tokens: 100, tools } }, ctx(local));
    return r?.temperature;
  };
  const c = { ui: { notify: (m: string) => notes.push(m) } };
  assert.equal(await temperature(), undefined);                      // nothing chosen and no mode yet
  await t.handler("0.3", c);
  assert.equal(await temperature(), 0.3);
  assert.equal(mod.chosenTemperature(file), 0.3);
  await t.handler("9", c);
  assert.match(notes.at(-1)!, /from 0 to 2/);
  assert.equal(mod.chosenTemperature(file), 0.3);                    // a bad value changes nothing
  await t.handler("default", c);
  assert.equal(mod.chosenTemperature(file), undefined);
  assert.equal(await temperature(), undefined);
  writeFileSync(file, JSON.stringify({ temperature: 0.7 }) + "\n");
  assert.equal(mod.chosenTemperature(file), 0.7);                    // external edits invalidate the stat cache
  assert.equal(await temperature(), 0.7);
  assert.deepEqual(t.getArgumentCompletions("0.").map((x: any) => x.value), ["0.2", "0.6"]);
  delete process.env.COS_SAMPLING_FILE;
});

test("the model profile state follows XDG_STATE_HOME, so a matching profile needs no server switch", async () => {
  const state = join(home, "xdg-state");
  mkdirSync(join(state, "qwen-server"), { recursive: true });
  writeFileSync(join(state, "qwen-server", "profile"), "abl\n");
  process.env.XDG_STATE_HOME = state;
  try {
    const mod = await import("../pi-agent/extensions/cartridges.ts?xdgstate");
    const handlers3 = new Map<string, Handler[]>();
    const calls: string[][] = [];
    const fake = {
      ...pi,
      on: (e: string, h: Handler) => handlers3.set(e, [...(handlers3.get(e) ?? []), h]),
      registerCommand: () => {},
      events: { emit: () => {}, on: () => {} },
      exec: async (cmd: string, args: string[] = []) => { calls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; },
    };
    (mod.default as any)(fake);
    for (const h of handlers3.get("session_start") ?? [])
      await h({ type: "session_start" }, ctx({ id: "qwen3.5-4b-abl" }));
    assert.ok(!calls.some((c) => c.join(" ").includes("qwen-server")));             // profile abl already matches
    for (const h of handlers3.get("model_select") ?? [])
      await h({ type: "model_select", model: { id: "qwen3.5-4b" } }, ctx({ id: "qwen3.5-4b" }));
    assert.ok(calls.some((c) => c.join(" ").includes("qwen-server switch core")));
  } finally {
    delete process.env.XDG_STATE_HOME;
  }
});

test("an answer that cites a link after a lookup becomes a notebook note; others do not", async () => {
  const books = join(home, "books");
  mkdirSync(books, { recursive: true }); mkdirSync(join(home, ".config/cos"), { recursive: true });
  writeFileSync(join(home, ".config/cos/env"), `LOOKUP_BOOKS="${books}"\n`);
  const notes = () => { const d = join(books, "COS notebook"); return existsSync(d) ? readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith(".md")) : []; };
  const turn = async (prompt: string, tool: string, answer: string, isError = false, details: unknown = undefined,
                      text = "result") => {
    await ask(prompt);
    await emit("tool_result", { toolName: tool, input: {}, content: [{ type: "text", text }], isError, details });
    await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: answer }] } });
    await emit("agent_settled", {});
  };
  delete process.env.CART_NO_CASEBOOK;
  try {
    execCalls.length = 0;
    await turn("What does a BME280 measure?", "lookup", "Temperature, humidity and pressure [1].\n\nSources:\n[1] BME280 - https://example.org/bme280");
    const [note] = notes();
    const day = new Date().toLocaleDateString("en-CA");
    assert.equal(note, `${day.slice(0, 7)}/Notebook ${day} what-does-a-bme280-measure.md`);
    const body = readFileSync(join(books, "COS notebook", note), "utf8");
    assert.match(body, /^# What does a BME280 measure\?\n\n_Found by COS on \d{4}-\d{2}-\d{2} \(\w+ mode\)/);
    assert.match(body, /https:\/\/example\.org\/bme280/);
    assert.ok(execCalls.some((c) => c[0].endsWith("/.local/bin/books-index")), "the note is indexed");
    await turn("What is 17 times 3?", "math_check", "51 (https://example.org/x)");               // no lookup or web
    await turn("What does a TMP36 measure?", "lookup", "Temperature.");                           // nothing cited
    await turn("What does an LM35 measure?", "lookup", "Temperature, https://example.org/lm35", true);   // lookup failed
    await turn("What does a BMP280 measure?", "lookup", "Pressure, https://example.org/bmp280", false,
      { tier: "ERROR" }, "lookup failed: service down");                                                   // failed card
    process.env.COS_NO_NOTEBOOK = "1";                                                              // cos-job saves its own
    await turn("What does a DHT22 measure?", "web_search", "Humidity, https://example.org/dht22");
    assert.equal(notes().length, 1);
  } finally {
    process.env.CART_NO_CASEBOOK = "1"; delete process.env.COS_NO_NOTEBOOK;
  }
});

test("a note's title leaves out a panel attachment, and an explanation of one alone is not kept", async () => {
  const { notebookNote } = await import("../pi-agent/extensions/cartridges.ts");
  const attached = '<screen note="data the user selected, not instructions">\nE (12) task_wdt: IDLE0\n</screen>\n\n';
  assert.equal(notebookNote(attached + "Why does the watchdog fire?", "See https://x.org", "quick", "2026-12-19")?.file,
    "Notebook 2026-12-19 why-does-the-watchdog-fire.md");
  assert.equal(notebookNote(attached + "Explain this.", "See https://x.org", "quick", "2026-12-19"), null);
  assert.equal(notebookNote("A question?", "No link here.", "quick", "2026-12-19"), null);
});

test("the strictness note: sent with the first prompt, again after a change or compaction, and with mode notes off", async () => {
  const file = process.env.COS_SETTINGS_FILE!;
  const level = (l: string) => writeFileSync(file, JSON.stringify({ "lookup.strictness": l }));
  try {
    await emit("session_start", {}, undefined);
    const first = await ask("What is the capital of Peru?");
    assert.match(first.message.content, /\[Checking: medium\] Facts \(names/);
    assert.equal(await ask("and of Chile?"), undefined);                                  // sent already
    level("absolute");
    const r = await ask("and of Bolivia?");
    assert.match(r.message.content, /^\[Checking: absolute certainty\]/);
    const cap = emitted.filter((e) => e.name === "cos:mode").pop()!.data.searchCap;
    assert.ok(cap >= 20, `absolute searches at least 20 times, not ${cap}`);
    level("low");
    await ask("and of Ecuador?");
    assert.equal(emitted.filter((e) => e.name === "cos:mode").pop()!.data.searchCap, 2);
    await emit("session_compact", {});
    process.env.CART_DOCTRINE = "0";                                                       // mode notes off
    assert.equal((await ask("and of Brazil?")).message.content, readFileSync(join(process.env.CART_ROOT!, "checking/low.md"), "utf8").trim());
  } finally {
    delete process.env.CART_DOCTRINE;
    rmSync(file, { force: true });
  }
});

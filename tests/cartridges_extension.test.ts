// Integration tests for pi-agent/extensions/cartridges.ts: the real extension and a fake Pi (events and context).
// Run: node --test tests/cartridges_extension.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "cart-ext-"));
const root = join(home, "carts");

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  registerCommand: () => {},
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
};
let systemPrompt = "";
const ctx = (model: Record<string, unknown> | undefined) => ({
  model, cwd: home, ui: { notify: () => {}, setStatus: () => {} }, getSystemPrompt: () => systemPrompt,
});
const local = { id: "qwen3.5-4b-uabl", contextWindow: 10_000, maxTokens: 8192 };
const emit = async (e: string, event: any = {}, model: Record<string, unknown> | undefined = local) => {
  let r: any;
  for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, ctx(model));
  return r;
};
const tools = [{ type: "function", function: { name: "read" } }];

before(async () => {
  mkdirSync(join(root, "math"), { recursive: true });
  writeFileSync(join(root, "math", "cartridge.json"), JSON.stringify({
    id: "math", triggers: ["\\bintegral\\b"], sampling: { temperature: 0.3 }, thinkingBudget: 512, vote: { auto: true },
  }));
  mkdirSync(join(root, "lookup"), { recursive: true });
  writeFileSync(join(root, "lookup", "cartridge.json"), JSON.stringify({
    id: "lookup", triggers: ["\\bwho (was|is)\\b"], sampling: { temperature: 0.6 }, thinkingBudget: 768, vote: { auto: false },
  }));
  writeFileSync(join(root, "lookup", "PROMPT.md"), "[Cartridge: library lookup]");
  process.env.HOME = home;
  process.env.CART_ROOT = root;
  process.env.CART_NO_CASEBOOK = "1";
  const mod = await import("../pi-agent/extensions/cartridges.ts");
  (mod.default as unknown as (api: typeof pi) => void)(pi);
  await emit("session_start", {}, undefined);
});

after(() => rmSync(home, { recursive: true, force: true }));

test("an agent turn to the local model asks for the model's full output limit", async () => {
  const r = await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 25, tools } });
  assert.equal(r.max_tokens, 8192);
});

test("requests without tools (summaries) and other providers keep Pi's limit", async () => {
  assert.equal(await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 25 } }), undefined);
  assert.equal(await emit("before_provider_request", { payload: { model: "gpt-x", max_tokens: 25, tools } }), undefined);
  assert.equal(await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 8192, tools } }), undefined);
});

test("an active cartridge adds its sampling and thinking budget next to the output limit", async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "Evaluate the integral of x^2" });
  const r = await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 100, tools } });
  assert.equal(r.max_tokens, 8192);
  assert.equal(r.temperature, 0.3);
  assert.equal(r.thinking_budget_tokens, 512);
});

test("a maths answer settles without a vote, even if its cartridge still carries the old auto-vote flag", async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "Evaluate the integral of x^2" });
  await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "ANSWER: 1/3" }] } });
  assert.equal(await emit("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
});

test("a turn after a tool result thinks for at most 512 tokens unless a cartridge allows more; other turns are unchanged", async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "Any tips for a manicure?" });
  const afterTool = [{ role: "user", content: "hi" }, { role: "assistant", content: "" }, { role: "tool", content: "out" }];
  assert.equal((await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools, messages: afterTool } })).thinking_budget_tokens, 512);
  const plain = await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools } });
  const userTurn = await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools, messages: afterTool.slice(0, 1) } });
  assert.equal(userTurn?.thinking_budget_tokens, plain?.thinking_budget_tokens);
  await emit("before_agent_start", { messageType: "user", prompt: "Who was Ada Lovelace?" });     // the lookup cartridge: 768
  assert.equal((await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools, messages: afterTool } })).thinking_budget_tokens, 768);
});

const toolMsgs = (n: number, chars: number) =>
  Array.from({ length: n }, (_, i) => ({ role: "toolResult", toolName: "read", content: [{ type: "text", text: `${i} ` + "x".repeat(chars) }] }));

test("old tool output is folded only once the prompt and messages pass 60% of the window", async () => {
  systemPrompt = "s".repeat(7_000);                                  // 2,000 tokens of a 10,000-token window
  assert.equal(await emit("context", { messages: toolMsgs(16, 700) }), undefined);   // ~5,200 tokens in all
  const r = await emit("context", { messages: toolMsgs(16, 1_000) });                // ~6,600 tokens
  const folded = r.messages.filter((m: any) => m.content[0].text.startsWith("[old read output folded"));
  assert.equal(folded.length, 8);                                     // fold point moves in chunks of 8
});

test("the fold decision does not depend on earlier folds (the cached prefix stays the same)", async () => {
  systemPrompt = "s".repeat(7_000);
  const a = await emit("context", { messages: toolMsgs(16, 1_000) });
  const b = await emit("context", { messages: toolMsgs(16, 1_000) });
  assert.deepEqual(a.messages, b.messages);
});

test("a domain cartridge carries over to a follow-up; the general-knowledge lookup cartridge does not", async () => {
  await emit("before_agent_start", { messageType: "user", prompt: "Evaluate the integral of x^2" });
  await emit("before_agent_start", { messageType: "user", prompt: "and from 0 to 1?" });
  assert.equal((await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools } })).temperature, 0.3);
  const doctrine = await emit("before_agent_start", { messageType: "user", prompt: "Who was Ada Lovelace?" });
  assert.equal(doctrine.message.content, "[Cartridge: library lookup]");
  await emit("before_agent_start", { messageType: "user", prompt: "Any tips for a manicure?" });
  assert.equal(await emit("before_provider_request", { payload: { model: "qwen3.5-4b", max_tokens: 9000, tools } }), undefined);
});

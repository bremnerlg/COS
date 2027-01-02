// Integration tests for pi-agent/extensions/loop-guard.ts: the real extension and a fake Pi (events, tool calls).
// Run: node --test tests/loop_guard.test.ts
import { before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const listeners = new Map<string, (data: unknown) => void>();
let toolListChanges = 0;
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  events: { on: (name: string, f: (data: unknown) => void) => listeners.set(name, f), emit: () => {} },
  getActiveTools: () => ["lookup", "kb_search", "read", "bash"],
  getAllTools: () => [],
  setActiveTools: () => { toolListChanges += 1; },
};
const ctx = { cwd: "/tmp", signal: undefined };
const emit = async (e: string, event: any = {}) => {
  let r: any;
  for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, ctx);
  return r;
};
const ask = (prompt: string) => emit("before_agent_start", { messageType: "user", prompt });
let id = 0;
const call = (toolName: string, input: Record<string, unknown>) => emit("tool_call", { toolName, input, toolCallId: `c${++id}` });
const QUESTIONS = ["boiling point of mercury", "tallest mountain in Peru", "author of Moby Dick", "speed of sound in water",
  "capital of Mongolia", "largest moon of Saturn", "founder of Rome legend", "melting point of tungsten"];

before(async () => {
  const mod = await import("../pi-agent/extensions/loop-guard.ts");
  (mod.default as unknown as (api: typeof pi) => void)(pi);
  await emit("session_start");
});

test("the search cap follows the mode: quick allows two searches, then asks for the answer", async () => {
  listeners.get("cos:mode")!({ mode: "quick", searchCap: 2 });
  await ask("q");
  assert.equal(await call("lookup", { question: QUESTIONS[0] }), undefined);
  assert.equal(await call("lookup", { question: QUESTIONS[1] }), undefined);
  const third = await call("lookup", { question: QUESTIONS[2] });
  assert.equal(third.block, true);
  assert.match(third.reason, /2 searches were already made/);
});

test("a disabled search tool stays declared and its calls are blocked; the tool list never changes", async () => {
  const again = await call("kb_search", { query: QUESTIONS[3] });
  assert.equal(again.block, true);
  assert.equal(again.terminate, false);
  assert.match(again.reason, /kb_search is disabled for this question/);
  assert.equal(toolListChanges, 0);
  assert.equal(await call("bash", { command: "ls" }), undefined);          // other tools keep working
});

test("a model that keeps calling disabled tools is stopped; the next prompt brings every tool back", async () => {
  let r: any;
  for (let i = 0; i < 4; i++) r = await call("lookup", { question: QUESTIONS[4 + i] });
  assert.equal(r.terminate, true);
  await ask("next question");
  assert.equal(await call("lookup", { question: QUESTIONS[7] + " again" }), undefined);
  assert.equal(toolListChanges, 0);
});

test("a prompt typed while COS answers (no before_agent_start) gets its own searches and its tools back", async () => {
  listeners.get("cos:mode")!({ mode: "quick", searchCap: 2 });
  await ask("Who was Ada Lovelace?");
  await emit("message_start", { message: { role: "user", content: [{ type: "text", text: "Who was Ada Lovelace?" }] } });
  assert.equal(await call("lookup", { question: "Ada Lovelace biography" }), undefined);
  assert.equal(await call("lookup", { question: "Analytical Engine notes author" }), undefined);
  assert.equal((await call("lookup", { question: "Charles Babbage collaborator" })).block, true);   // the cap is spent
  // the next prompt joins the running run as a follow-up
  await emit("message_start", { message: { role: "user", content: [{ type: "text", text: "and who was Alan Turing?" }] } });
  assert.equal(await call("lookup", { question: "Alan Turing biography" }), undefined);
  assert.equal(await call("kb_search", { query: "Turing machine definition" }), undefined);
  assert.equal(toolListChanges, 0);
});

test("without a mode the default cap of 10 searches applies", async () => {
  listeners.get("cos:mode")!({ mode: "coding" });
  await ask("q2");
  // distinct topics: a near-duplicate would be rephrased by asking the model server, which a unit test must not need
  const topics = ["volcano eruption history", "penguin diet antarctica", "violin string tension", "glacier retreat alps",
    "honeybee waggle dance", "saturn ring composition", "medieval castle moats", "coral reef bleaching",
    "jazz chord voicings", "desert cactus water"];
  for (const t of topics) assert.equal(await call("kb_search", { query: t }), undefined);
  assert.equal((await call("kb_search", { query: "tidal energy turbines" })).block, true);
});

test("large-file line counts are cached per file content and a limit clamps reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-guard-"));
  try {
    const f = join(dir, "big.txt");
    writeFileSync(f, ("x".repeat(100) + "\n").repeat(300));
    const first = await call("read", { path: f });
    assert.equal(first.block, true);
    assert.match(first.reason, /has 301 lines/);
    const input: Record<string, unknown> = { path: f, limit: 500 };
    assert.equal(await call("read", input), undefined);
    assert.equal(input.limit, 200);                                      // clamped silently
    writeFileSync(f, ("y".repeat(100) + "\n").repeat(260));
    const changed = await call("read", { path: f });
    assert.equal(changed.block, true);
    assert.match(changed.reason, /has 261 lines/);                       // cache invalidated by size/mtime
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web_search asks for at most 4 results, and web output is cut to 3,000 characters", async () => {
  const input: Record<string, unknown> = { query: "x" };
  await emit("tool_call", { toolName: "web_search", input, toolCallId: "w1" });
  assert.equal(input.num_results, 4);
  const fewer: Record<string, unknown> = { query: "y", num_results: 2 };
  await emit("tool_call", { toolName: "web_search", input: fewer, toolCallId: "w2" });
  assert.equal(fewer.num_results, 2);
  const r = await emit("tool_result", { toolName: "web_fetch", toolCallId: "w3", content: [{ type: "text", text: "a".repeat(7_000) }] });
  assert.ok(r.content[0].text.startsWith("a".repeat(3_000) + "\n...[loop-guard: 4000 more characters cut"));
  const saved = r.content[0].text.match(/the full text is in (\S+) /)![1];
  assert.equal(readFileSync(saved, "utf8"), "a".repeat(7_000));                 // the rest can still be read
  rmSync(saved);
  const own = "b".repeat(5_000) + "\n\n[Output truncated: 10 of 90 lines (5 KB of 50 KB). Full text saved to: /tmp/page.md]";
  const r2 = await emit("tool_result", { toolName: "web_fetch", toolCallId: "w5", content: [{ type: "text", text: own }] });
  assert.match(r2.content[0].text, /the full text is in \/tmp\/page\.md /);
  const searchOwn = "c".repeat(5_000) + "\n\n[Output truncated: 10 of 90 lines. Full results saved to: /tmp/results.md]";
  const r3 = await emit("tool_result", { toolName: "web_search", toolCallId: "w6", content: [{ type: "text", text: searchOwn }] });
  assert.match(r3.content[0].text, /the full text is in \/tmp\/results\.md /);
  assert.equal(await emit("tool_result", { toolName: "web_fetch", toolCallId: "w4", content: [{ type: "text", text: "short" }] }), undefined);
});

test("a rate-limited web search points to the local library and stays off for 15 minutes, across prompts", async () => {
  const LIMIT = "Error: Exa free MCP rate limit hit (429): too many requests\nSet EXA_API_KEY, TAVILY_API_KEY, BRAVE_API_KEY, or SEARXNG_URL";
  let now = Date.UTC(2026, 11, 24, 10, 0);
  const clock = mock.method(Date, "now", () => now);
  pi.getActiveTools = () => ["lookup", "kb_search", "web_search"];
  await ask("who discovered Ohm's law?");
  const other = await emit("tool_result", { toolName: "web_search", toolCallId: "wl0", isError: true,
    content: [{ type: "text", text: "Error: timed out after 25s searching for \"ohm\"" }] });
  assert.equal(other, undefined);                                                  // another failure: left alone
  assert.equal(await call("web_search", { query: "ohm" }), undefined);

  const r = await emit("tool_result", { toolName: "web_search", toolCallId: "wl1", isError: true,
    content: [{ type: "text", text: LIMIT }], details: { query: "ohm", error: LIMIT.slice(7) } });
  assert.match(r.content[0].text, /^web-guard: the web search is rate-limited, so web_search is off until \d\d:\d\d\. /);
  assert.match(r.content[0].text, /Search the locally downloaded material instead: lookup \(.*Wikipedia.*\) or kb_search \(.*books.*\)\. Do not call web_search again\.$/);
  assert.doesNotMatch(r.content[0].text, /EXA_API_KEY/);

  const again = await call("web_search", { query: "who discovered Ohm's law" });     // the same search: blocked
  assert.equal(again.block, true);
  assert.equal(again.terminate, false);
  assert.match(again.reason, /lookup \(/);
  assert.equal(await call("web_fetch", { url: "https://example.org" }), undefined);  // reading a page still works
  assert.equal(await call("lookup", { question: "Georg Ohm discovery" }), undefined);
  let r2: any;
  for (let i = 0; i < 3; i++) r2 = await call("web_search", { query: `ohm ${i}` });
  assert.equal(r2.terminate, true);                                                // a model that keeps trying is stopped

  await ask("capital of Mongolia?");                                               // the next prompt: still resting
  pi.getActiveTools = () => ["web_search"];                                       // the local tools turned off (/source)
  const none = await call("web_search", { query: "capital of Mongolia" });
  assert.equal(none.block, true);
  assert.match(none.reason, /No local search is installed: answer from what you already have/);

  now += 15 * 60_000;                                                              // rested: the web is back
  await emit("session_start");
  assert.equal(await call("web_search", { query: "capital of Mongolia" }), undefined);
  pi.getActiveTools = () => ["lookup", "kb_search", "read", "bash"];
  clock.mock.restore();
});

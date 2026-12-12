// Unit tests for the search guard in loop-guard.ts. Run: node unit.mjs
process.env.SEARCH_GUARD_URL = "http://127.0.0.1:1"; // closed port: the local model is "unreachable"
import assert from "node:assert";
const G = await import(`${process.env.COS_AGENT_DIR ?? `${process.env.HOME}/.local/share/cos/agent`}/extensions/loop-guard.ts`);
const { normalize, isNearDup, pickCandidate, keywordQuery } = G;

let fails = 0;
const t = async (name, fn) => {
  try { await fn(); console.log("PASS", name); } catch (e) { fails++; console.log("FAIL", name, "-", e.message); }
};
const dup = (a, b) => isNearDup(normalize(a), normalize(b), a, b);

await t("normalize drops stopwords/filler, keeps ids", () => {
  const n = normalize("What is the ESP32 GPIO matrix? Cite the source, page.");
  assert.deepStrictEqual([...n].sort(), ["esp32", "gpio", "matrix"]);
});
await t("normalize stems", () => {
  assert.ok(normalize("running tests").has("runn") || normalize("running tests").has("run"));
  assert.deepStrictEqual([...normalize("registers")], ["register"]);
  assert.deepStrictEqual([...normalize("boxes")], ["box"]);
  assert.deepStrictEqual([...normalize("bus")], ["bus"]);
});
await t("esp32 gpio reorder is dup", () => assert.ok(dup("ESP32 GPIO matrix output enable", "GPIO matrix output enable on the ESP32")));
await t("uart vs i2c not dup", () => assert.ok(!dup("UART baud rate divider", "I2C clock stretching")));
await t("mpemba containment dup", () => assert.ok(dup("what is the Mpemba effect", "Mpemba effect")));
await t("sound vs light not dup", () => assert.ok(!dup("speed of sound in water", "speed of light in water")));
await t("plural/case dup", () => assert.ok(dup("Stepper motor drivers", "stepper motor driver")));
await t("single-token subset is not containment dup", () => assert.ok(!dup("timer", "timer interrupt configuration register")));
await t("two-token subset is dup", () => assert.ok(dup("timer interrupt", "timer interrupt configuration register")));
await t("empty sets: equal only if raw equal", () => {
  assert.ok(isNearDup(normalize("what is the"), normalize("what is the"), "what is the", "What is the"));
  assert.ok(!isNearDup(normalize("what is"), normalize("the"), "what is", "the"));
});
await t("pickCandidate first non-dup", () => {
  assert.strictEqual(pickCandidate(["mpemba effect"], ["the Mpemba effect", "hot water freezes faster", "x"]), "hot water freezes faster");
});
await t("pickCandidate none", () => assert.strictEqual(pickCandidate(["mpemba effect"], ["Mpemba effect explained", ""]), null));
await t("keywordQuery", () => assert.strictEqual(keywordQuery("What is the Mpemba effect?"), "mpemba effect"));

// ---- fake-API test of the extension ----
function makePi() {
  const h = {};
  const calls = { setActive: [] };
  let active = ["read", "bash", "lookup", "kb_search", "lookup_open", "kb_page"];
  const pi = {
    on: (n, f) => { h[n] = f; },
    getActiveTools: () => [...active],
    getAllTools: () => ["read", "bash", "lookup", "kb_search", "lookup_open", "kb_page"].map((name) => ({ name })),
    setActiveTools: (n) => { active = [...n]; calls.setActive.push([...n]); },
  };
  return { pi, h, calls, getActive: () => active, setActive: (a) => { active = a; } };
}
const ctx = { cwd: "/tmp", signal: undefined };
let id = 0;
const run = async (m, tool, input) => {
  const ev = { toolCallId: "c" + ++id, toolName: tool, input: { ...input } };
  const r = await m.h.tool_call(ev, ctx);
  return { ev, r };
};
const finish = async (m, ev, text) => m.h.tool_result({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.input, content: [{ type: "text", text }], isError: false }, ctx);
const fresh = async () => {
  const m = makePi();
  G.default(m.pi);
  await m.h.session_start({}, ctx);
  await m.h.before_agent_start({ messageType: "user", prompt: "What is the Mpemba effect?" }, ctx);
  return m;
};

await t("extension: dup kb_search -> keyword fallback rewrite + note", async () => {
  const m = await fresh();
  const a = await run(m, "kb_search", { query: "Mpemba effect hot water" });
  assert.strictEqual(a.r, undefined);
  await finish(m, a.ev, "Physics Book p.3\nline2\n\nline3");
  const b = await run(m, "kb_search", { query: "the Mpemba effect in hot water", book: undefined });
  // keywords of the original are a near-dup of the earlier query -> must end in answer-now, terminate false
  assert.strictEqual(b.r.block, true);
  assert.strictEqual(b.r.terminate, false);
  assert.match(b.r.reason, /Answer now/);
  assert.match(b.r.reason, /Physics Book p\.3/);
  assert.ok(!m.getActive().includes("kb_search") && !m.getActive().includes("lookup"));
  assert.ok(m.getActive().includes("kb_page"));
  // next user prompt restores
  await m.h.before_agent_start({ messageType: "user", prompt: "next" }, ctx);
  assert.ok(m.getActive().includes("kb_search") && m.getActive().includes("lookup"));
});
await t("extension: different book filter is a new search", async () => {
  const m = await fresh();
  const a = await run(m, "kb_search", { query: "gpio matrix" });
  const b = await run(m, "kb_search", { query: "gpio matrix", book: "TRM" });
  assert.strictEqual(a.r, undefined);
  assert.strictEqual(b.r, undefined);
});
await t("extension: module/scope ignored in comparison", async () => {
  const m = await fresh();
  await run(m, "lookup", { question: "UART baud rate divider", scope: "wiki" });
  const b = await run(m, "lookup", { question: "UART baud rate divider", scope: "books" });
  assert.strictEqual(b.r.block, true); // dup, model unreachable, keywords also dup
  assert.strictEqual(b.r.terminate, false);
});
await t("extension: search-guard blocks never terminate the run", async () => {
  const m = await fresh();
  await run(m, "lookup", { question: "UART baud rate divider" });
  for (let i = 0; i < 8; i++) { const x = await run(m, "lookup", { question: "UART baud rate divider" }); assert.strictEqual(x.r.terminate, false); }
});
await t("extension: dup with unreachable model can rewrite when keywords differ", async () => {
  const m = await fresh();
  const a = await run(m, "kb_search", { query: "esp32 gpio matrix output" });
  await finish(m, a.ev, "x");
  // dup via containment of 2 tokens; keywords {esp32,gpio,matrix,output} equals same set => still dup -> block
  const b = await run(m, "kb_search", { query: "gpio matrix" });
  assert.strictEqual(b.r.block, true);
});
await t("extension: exact repeat kb_page returns cached text in reason", async () => {
  const m = await fresh();
  const a = await run(m, "kb_page", { title: "Book", page: 5 });
  assert.strictEqual(a.r, undefined);
  await finish(m, a.ev, "PAGE FIVE TEXT");
  const b = await run(m, "kb_page", { page: 5, title: "Book" });
  assert.strictEqual(b.r.block, true);
  assert.strictEqual(b.r.terminate, false);
  assert.match(b.r.reason, /PAGE FIVE TEXT/);
  const c = await run(m, "kb_page", { title: "Book", page: 6 });
  assert.strictEqual(c.r, undefined);
});
await t("extension: 11th search -> answer-now", async () => {
  const m = await fresh();
  const words = ["alpha","bravo","charlie","delta","echo","foxtrot","golf","hotel","india","juliet","kilo"];
  for (let i = 0; i < 10; i++) {
    const x = await run(m, i % 2 ? "lookup" : "kb_search", i % 2 ? { question: words[i] + " zebra" + i } : { query: words[i] + " yak" + i });
    assert.strictEqual(x.r, undefined, "search " + (i + 1));
  }
  const y = await run(m, "kb_search", { query: "kilo quokka" });
  assert.strictEqual(y.r.block, true);
  assert.strictEqual(y.r.terminate, false);
  assert.match(y.r.reason, /Answer now/);
  assert.ok(!m.getActive().includes("kb_search"));
});
await t("extension: note prepended and total bounded", async () => {
  // simulate a rewrite via a reachable fake model server
  const http = await import("node:http");
  const srv = http.createServer((q, s) => { q.resume(); q.on("end", () => { s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ queries: ["Mpemba effect", "hot water freezes faster", "supercooling of warm water"] }) } }] })); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.SEARCH_GUARD_URL = "http://127.0.0.1:" + srv.address().port;
  try {
    const m = await fresh();
    const a = await run(m, "kb_search", { query: "Mpemba effect", book: "B" });
    await finish(m, a.ev, "x");
    const b = await run(m, "kb_search", { query: "what is the Mpemba effect", book: "B" });
    assert.strictEqual(b.r, undefined);
    assert.strictEqual(b.ev.input.query, "hot water freezes faster");
    assert.ok(!("book" in b.ev.input));
    const res = await finish(m, b.ev, "y".repeat(20000));
    assert.match(res.content[0].text, /^\[search-guard: "what is the Mpemba effect" was already searched; searched "hot water freezes faster" instead/);
    assert.ok(res.content[0].text.length < 9000);
  } finally { srv.close(); process.env.SEARCH_GUARD_URL = "http://127.0.0.1:1"; }
});


await t("extension: repeat counters reset at the next user prompt", async () => {
  const m = await fresh();
  for (let i = 0; i < 2; i++) assert.strictEqual((await run(m, "bash", { command: "ls /tmp/x" })).r, undefined);
  assert.strictEqual((await run(m, "bash", { command: "ls /tmp/x" })).r.block, true);
  await m.h.before_agent_start({ messageType: "user", prompt: "next" }, ctx);
  assert.strictEqual((await run(m, "bash", { command: "ls /tmp/x" })).r, undefined);
});
await t("extension: lookup_open ref with and without angle brackets share the cache", async () => {
  const m = await fresh();
  const a = await run(m, "lookup_open", { ref: "<wp:Lake_Baikal#1>" });
  await finish(m, a.ev, "BAIKAL TEXT");
  const b = await run(m, "lookup_open", { ref: "wp:Lake_Baikal#1" });
  assert.strictEqual(b.r.block, true);
  assert.match(b.r.reason, /BAIKAL TEXT/);
});
await t("extension: failed lookup is not remembered as a search", async () => {
  const m = await fresh();
  const a = await run(m, "lookup", { question: "capital of France" });
  await finish(m, a.ev, "lookup failed: server down");
  const b = await run(m, "lookup", { question: "capital of France" });
  assert.strictEqual(b.r, undefined);
  assert.strictEqual(b.ev.input.question, "capital of France");
});
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);

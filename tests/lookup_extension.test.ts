// Integration tests for pi-agent/extensions/lookup/index.ts: the real extension with a stub lookup command (in a
// temporary HOME) and a fake Pi. The final check (agent_before_settle) compares each answer with its own prompt's
// lookups.
// Run: node --test tests/lookup_extension.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const piModules = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent/node_modules");
const skip = existsSync(join(piModules, "@earendil-works/pi-tui")) ? false : "COS's Pi is not installed (needs its pi-tui, pi-ai and typebox)";
const dir = mkdtempSync(join(tmpdir(), "lookup-ext-"));
const bin = join(dir, ".local/share/cartridges/lookup/bin/lookup");
mkdirSync(join(bin, ".."), { recursive: true });
// every question gets the same checked card: Canberra, with its source; the claim check (lookup check) finds one
// claim in one source and one in none
writeFileSync(bin, `#!/usr/bin/env bash
if [ "$1" = check ]; then
  cat >"${dir}/check-input.json"
  printf '%s\\n' '{"claims": [{"claim": "Canberra is the capital of Australia.", "verdict": "single source", "support": [{"title": "Canberra (Wikipedia)", "ref": "wp:Canberra#0"}], "against": []}, {"claim": "Canberra has 9 million people.", "verdict": "unsupported", "support": [], "against": []}, {"claim": "Australia is in Oceania.", "verdict": "confirmed", "support": [], "against": []}]}'
  exit 0
fi
printf '%s\\n' '{"text": "ANSWER: Canberra is the capital of Australia.\\nSOURCES\\n[1] Wikipedia: Canberra", "tier": "CONFIRMED"}'
`);
chmodSync(bin, 0o755);
const ext = join(dir, "ext");
mkdirSync(join(ext, "lookup"), { recursive: true });
mkdirSync(join(ext, "options"));
for (const f of ["index.ts", "sources.ts"]) copyFileSync(join(repo, "pi-agent/extensions/lookup", f), join(ext, "lookup", f));
copyFileSync(join(repo, "pi-agent/extensions/options/settings.ts"), join(ext, "options/settings.ts"));
if (!skip) symlinkSync(piModules, join(ext, "node_modules"));
// the strictness comes from Options: a settings file of this test's own, with the repository's schema
const settingsFile = join(dir, "settings.json");
process.env.COS_SETTINGS_FILE = settingsFile;
process.env.COS_SETTINGS_SCHEMA = join(repo, "cartridges/lib/settings.json");
const strictness = (level: string) => writeFileSync(settingsFile, JSON.stringify({ "lookup.strictness": level }));
after(() => rmSync(dir, { recursive: true, force: true }));

type Handler = (event: any, ctx: any) => any;
const SYSTEM = '<project_instructions path="/home/u/.pi/agent/AGENTS.md">\nAnswer briefly.\n</project_instructions>';
async function load() {
  process.env.HOME = dir;                                      // the extension finds the stub lookup in HOME
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const pi = {
    on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    sendMessage: () => {},
  };
  const mod = await import(join(ext, "lookup/index.ts"));
  mod.default(pi);
  const emit = async (e: string, event: any = {}) => {
    let r: any;
    for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, { getSystemPrompt: () => SYSTEM });
    return r;
  };
  const settle = (reply: string) => emit("agent_before_settle", {
    // Pi's settle context: the stored conversation is contextMessages
    outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: reply }] }],
      llmMessages: [], contextEntries: [], pendingMessages: [], canContinue: true },
  });
  // a settle whose stored conversation is MSGS (role and text each)
  const settleWith = (msgs: Array<[string, string]>) => emit("agent_before_settle", {
    outcome: "completed", entries: [], context: { contextMessages: msgs.map(([role, text]) => ({ role, content: [{ type: "text", text }] })),
      llmMessages: [], contextEntries: [], pendingMessages: [], canContinue: true },
  });
  return { emit, settle, settleWith, mod, lookup: (question: string) => tools.get("lookup").execute("c1", { question }, undefined, undefined) };
}

test("an answer with a number no lookup returned is sent back once to be corrected", { skip }, async () => {
  const { emit, settle, lookup } = await load();
  await emit("before_agent_start", { messageType: "user", prompt: "What is the capital of Australia?" });
  await lookup("capital of Australia");
  const r = await settle("Canberra [1], population 467,194.");
  assert.equal(r?.continue, true);
  assert.match(r.entries[0].content, /467,194/);
  assert.equal(await settle("Canberra [1], population 467,194."), undefined);          // once per prompt
});

test("a prompt typed while COS answers is judged against its own lookups, not the previous prompt's", { skip }, async () => {
  const { emit, settle, lookup } = await load();
  await emit("before_agent_start", { messageType: "user", prompt: "What is the capital of Australia?" });
  await emit("message_start", { message: { role: "user", content: [{ type: "text", text: "What is the capital of Australia?" }] } });
  await lookup("capital of Australia");
  assert.equal(await settle("Canberra [1]."), undefined);
  // the next prompt joins the running run (no before_agent_start) and needs no lookup: its numbers are its own
  await emit("message_start", { message: { role: "user", content: [{ type: "text", text: "What is 1234 times 2?" }] } });
  assert.equal(await settle("1234 times 2 is 2468."), undefined);
});

test("a source list is backed by a tool result that holds its URL or the first words of its title", { skip }, async () => {
  const { mod } = await load();
  const wiki = "[1] Canada - Wikipedia - https://en.wikipedia.org/wiki/Canada";
  assert.deepEqual(mod.unbackedSources(`About 40 million.\n\n${wiki}`, []), ["Canada - Wikipedia - https://en.wikipedia.org/wiki/Canada"]);
  assert.deepEqual(mod.unbackedSources(`About 40 million.\n\n${wiki}.`, ["Title: Canada\nURL: https://en.wikipedia.org/wiki/Canada"]), []);
  assert.deepEqual(mod.unbackedSources("Canberra.\n\n**[1]** Wikipedia: Canberra", ["ANSWER: Canberra\nSOURCES\n[1] Wikipedia: Canberra"]), []);
  assert.deepEqual(mod.unbackedSources("You're welcome, Sir.\n\n[1] No search performed - simple acknowledgment", []),
    ["No search performed - simple acknowledgment"]);
  assert.deepEqual(mod.unbackedSources("Shakespeare.\n\nSources: [1] Wikipedia - Hamlet - https://en.wikipedia.org/wiki/Hamlet", []),
    ["Wikipedia - Hamlet - https://en.wikipedia.org/wiki/Hamlet"]);                           // a list on its heading's line
  assert.deepEqual(mod.unbackedSources("Canberra [1] is the capital.", []), []);              // an inline mark is not a list
  assert.deepEqual(mod.unbackedSources("Quick mode.\n\n[1] Agent instructions - /home/u/.pi/agent/AGENTS.md", [SYSTEM]), []);
  assert.deepEqual(mod.unbackedSources("Quick mode.\n\n[1] Notes - /home/u/notes/todo.md", [SYSTEM]), ["Notes - /home/u/notes/todo.md"]);
  assert.deepEqual(mod.unbackedSources("You're welcome, Sir.\n\nSir.", []), []);
});

test("a reply that lists sources when nothing was searched is sent back once; a search or an earlier one backs them", { skip }, async () => {
  const { emit, settleWith } = await load();
  const made = "About 40 million people live in Canada.\n\n[1] Canada - Wikipedia - https://en.wikipedia.org/wiki/Canada\n\nSir.";
  await emit("before_agent_start", { messageType: "user", prompt: "What is the population of Canada?" });
  const r = await settleWith([["user", "What is the population of Canada?"], ["assistant", made]]);
  assert.equal(r?.continue, true);
  assert.equal(r.entries[0].customType, "lookup-gate");
  assert.match(r.entries[0].content, /nothing was searched for this message/);
  assert.match(r.entries[0].content, /Canada - Wikipedia/);
  assert.equal(await settleWith([["user", "What is the population of Canada?"], ["assistant", made]]), undefined);   // once per prompt
  // a search in this run (web_search is not lookup, so no cards): its sources are the search's to judge
  await emit("before_agent_start", { messageType: "user", prompt: "What is the population of Canada?" });
  assert.equal(await settleWith([["user", "What is the population of Canada?"], ["toolResult", "Canada: 41 million"], ["assistant", made]]), undefined);
  // a follow-up that cites an earlier search of the conversation
  await emit("before_agent_start", { messageType: "user", prompt: "and its capital?" });
  const earlier: Array<[string, string]> = [["user", "What is the population of Canada?"], ["toolResult", "https://en.wikipedia.org/wiki/Canada"],
    ["assistant", made], ["user", "and its capital?"], ["assistant", "Ottawa.\n\n[1] Canada - Wikipedia - https://en.wikipedia.org/wiki/Canada"]];
  assert.equal(await settleWith(earlier), undefined);
  // a question about the assistant that cites the file its instructions came from (named in the system prompt)
  await emit("before_agent_start", { messageType: "user", prompt: "what are your instructions?" });
  assert.equal(await settleWith([["user", "what are your instructions?"], ["assistant", "Answer briefly.\n\n[1] AGENTS.md - /home/u/.pi/agent/AGENTS.md"]]), undefined);
  // small talk with no source list
  await emit("before_agent_start", { messageType: "user", prompt: "thanks" });
  assert.equal(await settleWith([["user", "thanks"], ["assistant", "You're welcome, Sir.\n\nSir."]]), undefined);
  // small talk that re-lists an earlier answer's sources no tool returned
  await emit("before_agent_start", { messageType: "user", prompt: "thanks" });
  assert.equal((await settleWith([["user", "thanks"], ["assistant", "You're welcome, Sir.\n\n[1] Greeting - Common social interaction"]]))?.continue, true);
});

test("strictness: Off runs no gate, Low only the numbers one, Absolute adds the claim check to the same continuation", { skip }, async () => {
  const { emit, settle, lookup, mod } = await load();
  const ask = async () => { await emit("before_agent_start", { messageType: "user", prompt: "Capital of Australia?" }); await lookup("capital of Australia"); };
  try {
    strictness("off");
    await ask();
    assert.equal(await settle("Canberra, with 9000000 people, founded by Smithers."), undefined);
    strictness("low");
    await ask();
    assert.equal(await settle("Canberra, founded by Smithers [1]."), undefined);             // names are not checked at Low
    await ask();
    assert.match((await settle("Canberra, with 9000000 people [1]."))!.entries[0].content, /numbers .* 9000000/);
    strictness("absolute");
    await ask();
    const r = await settle("Canberra is the capital [1]. It has 9 million people [1].");
    const text = r!.entries[0].content;
    assert.match(text, /The claim check found: "Canberra is the capital of Australia\." is in one source only \(Canberra \(Wikipedia\) <wp:Canberra#0>\): keep it, marked "\(single source: \[n\]\)"/);
    assert.match(text, /"Canberra has 9 million people\.": no source states it\. Remove it, or correct it from a source\./);
    assert.doesNotMatch(text, /Oceania/);                                                   // confirmed: nothing asked
    const sent = JSON.parse(readFileSync(join(dir, "check-input.json"), "utf8"));
    assert.equal(sent.reply, "Canberra is the capital [1]. It has 9 million people [1].");
    assert.match(sent.evidence[0], /ANSWER: Canberra/);                                       // this prompt's cards
    assert.deepEqual(mod.claimIssues([{ claim: "X is Y.", verdict: "conflict", support: [{ title: "A", ref: "wp:A#1" }], against: [{ title: "B", ref: "wp:B#2" }] }]),
      ['"X is Y.": the sources disagree (A <wp:A#1>; B <wp:B#2>). Say so and give what each states (lookup_open reads them).']);
  } finally {
    rmSync(settingsFile, { force: true });
  }
});

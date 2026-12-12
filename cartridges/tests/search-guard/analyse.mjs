// usage: node analyse.mjs FILE.jsonl...   -- checks Pi --mode json runs against the search-guard goals
import { readFileSync } from "node:fs";
const { normalize, isNearDup } = await import(`${process.env.COS_AGENT_DIR ?? `${process.env.HOME}/.local/share/cos/agent`}/extensions/loop-guard.ts`);
const FIELD = { lookup: "question", kb_search: "query" };
const txt = (c) => (Array.isArray(c) ? c.map((x) => (x?.type === "text" ? x.text ?? "" : "")).join("\n") : String(c ?? ""));
let allOk = true;
for (const file of process.argv.slice(2)) {
  const ev = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const starts = new Map();
  const searches = []; // executed {tool, query}
  let blocked = 0, lastAssistant = null, settledAborted = false;
  for (const e of ev) {
    if (e.type === "tool_execution_start") starts.set(e.toolCallId, e.args ?? {});
    if (e.type === "tool_execution_end" && FIELD[e.toolName]) {
      const out = txt(e.result?.content);
      // blocked calls come back as an error whose text is the guard's reason; they were not executed
      if (e.isError && /search-guard|loop-guard/.test(out)) { blocked++; continue; }
      let q = String((starts.get(e.toolCallId) ?? {})[FIELD[e.toolName]] ?? "");
      const m = out.match(/^\[search-guard: ".*?" was already searched; searched "(.*?)" instead\./); // the rewrite is shown only in the note
      const book = m ? undefined : (starts.get(e.toolCallId) ?? {}).book; // a rewrite drops the book filter
      if (m) q = m[1];
      searches.push({ tool: e.toolName, query: q, book });
    }
    if (e.type === "message_end" && e.message?.role === "assistant") lastAssistant = e.message;
    if (e.type === "agent_settled") settledAborted = !!e.aborted;
  }
  const answer = lastAssistant && Array.isArray(lastAssistant.content) ? lastAssistant.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim() : "";
  const terminated = settledAborted || ["aborted", "error"].includes(lastAssistant?.stopReason) || !lastAssistant;
  const dups = [];
  for (let i = 0; i < searches.length; i++)
    for (let j = 0; j < i; j++)
      if (searches[i].tool === searches[j].tool && searches[i].book === searches[j].book && isNearDup(normalize(searches[i].query), normalize(searches[j].query), searches[i].query, searches[j].query)) dups.push(`"${searches[j].query}" ~ "${searches[i].query}"`);
  const fails = [];
  if (dups.length) fails.push(`near-dup searches: ${dups.join("; ")}`);
  if (searches.length > 10) fails.push(`${searches.length} searches`);
  if (!answer) fails.push("no final answer");
  if (terminated) fails.push("terminated/aborted");
  if (fails.length) allOk = false;
  console.log(`${fails.length ? "FAIL" : "PASS"} ${file}: searches=${searches.length} blocked=${blocked} answer=${answer.length}ch${fails.length ? " | " + fails.join(" | ") : ""}`);
}
console.log(allOk ? "OVERALL PASS" : "OVERALL FAIL");
process.exit(allOk ? 0 : 1);

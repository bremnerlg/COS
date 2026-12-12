/**
 * cartridges: hot-swappable domain modules for the local 4B agent.
 *  - Loads ~/.local/share/cartridges/<id>/{cartridge.json, PROMPT.md} (c99, asm-x86, asm-riscv, asm-xtensa,
 *    electronics, math).
 *  - Classifies each user prompt with trigger regexes (domain cartridges are sticky across follow-ups), invisibly: the topic only picks
 *    the per-request sampling and thinking budget, the gates and the casebook. Every tool is always available.
 *    The topic's PROMPT.md is also injected once as a hidden message (re-injected after compaction);
 *    CART_DOCTRINE=0 turns that off, leaving only AGENTS.md (playbook, domain rules, library map).
 *  - Model picker: /model lists qwen3.5-4b (core), -fast, -abl, -uabl; picking one switches qwen-server.
 *  - Gates before a run settles (max 2 forced continuations): unverified files, math answers without a vote,
 *    hardware addresses in the answer that no tool returned.
 *  - Folds old tool output in large chunks when the context is filling up (keeps the cached prefix stable).
 *  - Agent turns to the local server ask for the model's full output limit: Pi's own limit subtracts an estimate
 *    of the prompt that runs high and cut replies to a few tokens near a full window; llama-server stops at its
 *    real context size instead, and Pi's length recovery handles a window that is really full.
 *  - Saves verified solutions to a per-cartridge casebook indexed by kb (off when CART_NO_CASEBOOK=1).
 * Commands: /fast (skip the vote gate for the next prompt).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";

const DATA = join(homedir(), ".local/share/cartridges");            // casebooks are always written here
const ROOT = process.env.CART_ROOT || DATA;                         // cartridge definitions (snapshot in evals)
const VERIFIABLE = new Set([".c", ".s", ".asm", ".py", ".cir", ".sp", ".net"]);
const MAX_GATES = 2;
const STICKLESS = new Set(["lookup"]);                             // cartridges that do not carry over to follow-ups
const FOLD_AT = 0.6;                                               // share of the context window
const DOCTRINE = process.env.CART_DOCTRINE !== "0";   // V1 (AGENTS.md only) lost 14/22 vs 17/22: keep it on
// Pi model id -> qwen-server profile (models.json lists the ids; every profile serves the alias qwen3.5-4b,
// and llama-server answers any model id, so requests need no rewriting)
const PROFILE_OF: Record<string, string> = {
  "qwen3.5-4b": "core", "qwen3.5-4b-fast": "fast", "qwen3.5-4b-abl": "abl", "qwen3.5-4b-uabl": "uabl",
};
const PROFILE_FILE = join(homedir(), ".local/state/qwen-server/profile");
const ORDER = ["asm-xtensa", "asm-riscv", "asm-x86", "electronics", "math", "c99", "lookup"]; // tie-break: specific first, general knowledge last

type Cart = {
  id: string; triggers: RegExp[]; sampling: Record<string, number>; thinkingBudget: number;
  vote: { auto?: boolean }; doctrine: string;
};
type Run = {
  prompt: string; written: Set<string>; lastWrite: Map<string, number>; verifiedOk: Map<string, number>;
  seq: number; voted: boolean; verifyPassed: boolean; strongVote: boolean; toolText: string; finalText: string;
  gates: number;
};

const freshRun = (prompt = ""): Run => ({
  prompt, written: new Set(), lastWrite: new Map(), verifiedOk: new Map(), seq: 0, voted: false,
  verifyPassed: false, strongVote: false, toolText: "", finalText: "", gates: 0,
});

function loadCarts(): Cart[] {
  const out: Cart[] = [];
  if (!existsSync(ROOT)) return out;
  for (const d of readdirSync(ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = join(ROOT, d.name, "cartridge.json");
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      const p = join(ROOT, d.name, "PROMPT.md");
      out.push({
        id: j.id, triggers: (j.triggers ?? []).map((t: string) => new RegExp(t, "i")),
        sampling: j.sampling ?? {}, thinkingBudget: j.thinkingBudget ?? 0,
        vote: j.vote ?? {}, doctrine: existsSync(p) ? readFileSync(p, "utf8").trim() : "",
      });
    } catch {
      // a broken cartridge must not break Pi
    }
  }
  return out;
}

function rank(carts: Cart[], text: string) {
  return carts
    .map((c) => ({ id: c.id, score: c.triggers.reduce((n, r) => n + (r.test(text) ? 1 : 0), 0) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? (content as Array<{ type?: string; text?: string }>).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n")
    : typeof content === "string" ? content : "";

export default function (pi: ExtensionAPI) {
  let carts: Cart[] = [];
  let active: string[] = [];
  let injectedKey = "";
  let skipVoteOnce = false;
  let run = freshRun();
  let cwd = process.cwd();

  const byId = (id: string) => carts.find((c) => c.id === id);
  const absPath = (p: string) => (p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(cwd, p));

  const showProfile = (profile: string, ctx: any) => {
    try { ctx.ui.setStatus("model-profile", profile && profile !== "core" ? `model: ${profile}` : undefined); } catch { /* UI API mismatch: ignore */ }
  };

  const currentProfile = () => { try { return readFileSync(PROFILE_FILE, "utf8").trim(); } catch { return ""; } };
  // switch the model server to the profile of the chosen model (no-op when it already runs it)
  // calls are chained on one promise so session_start and model_select never run two switches at once
  let switching: Promise<void> = Promise.resolve();
  const doSwitch = async (modelId: string | undefined, ctx: any) => {
    const want = modelId ? PROFILE_OF[modelId] : undefined;
    if (!want) return;
    if (currentProfile() === want) { showProfile(want, ctx); return; }
    try { ctx.ui.notify(`switching the model server to ${want} ...`, "info"); } catch { /* no UI */ }
    let ok = false;
    let last = "";
    try {
      const r = await pi.exec(join(homedir(), ".local/bin/qwen-server"), ["switch", want], { timeout: 240_000 });
      ok = r.code === 0;
      last = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").pop() ?? "";
    } catch (e) {
      last = `qwen-server switch failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    try { ctx.ui.notify(last || `switched to ${want}`, ok ? "info" : "warning"); } catch { /* no UI */ }
    showProfile(ok ? want : currentProfile(), ctx);
  };
  const ensureProfile = (modelId: string | undefined, ctx: any) => {
    const next = switching.then(() => doSwitch(modelId, ctx));
    switching = next.catch(() => undefined);
    return next;
  };

  pi.on("session_start", async (_e, ctx) => {
    showProfile(currentProfile(), ctx);
    carts = loadCarts();
    active = [];
    injectedKey = "";
    run = freshRun();
    cwd = ctx.cwd;
    await ensureProfile(ctx.model?.id, ctx);
  });
  pi.on("model_select", async (event, ctx) => {
    await ensureProfile(event.model?.id, ctx);
  });
  pi.on("session_compact", async () => {
    injectedKey = ""; // the summary may have dropped the doctrine: inject again on the next prompt
  });

  pi.registerCommand("fast", {
    description: "Skip the vote accuracy check for the next prompt",
    handler: async (_a, ctx) => { skipVoteOnce = true; ctx.ui.notify("vote check skipped for the next prompt", "info"); },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return undefined;
    cwd = ctx.cwd;
    run = freshRun(event.prompt ?? "");
    if (!carts.length) carts = loadCarts();
    const r = rank(carts, run.prompt);
    if (r.length) {
      active = [r[0].id];
      if (r[1] && r[1].score >= 2) active.push(r[1].id);
    } else {
      // a domain cartridge stays for follow-ups (they rarely repeat the domain words); general-knowledge lookup does
      // not, or every later question (advice, small talk) would be pushed through the library first
      active = active.filter((id) => !STICKLESS.has(id));
    }
    const key = active.join("+");
    if (!DOCTRINE || !key || key === injectedKey) return undefined;
    injectedKey = key;
    const docs = active.map((id) => byId(id)?.doctrine ?? "").filter(Boolean).join("\n\n");
    return { message: { customType: "cartridge-doctrine", content: docs, display: false } };
  });

  // per-request output limit, sampling and thinking budget for the local llama.cpp model
  pi.on("before_provider_request", (event, ctx) => {
    const p = event.payload as Record<string, unknown> | undefined;
    if (!p || typeof p.model !== "string" || !/qwen/i.test(p.model)) return undefined;
    const out: Record<string, unknown> = { ...p };
    const limit = ctx?.model?.maxTokens;
    // agent turns only (they carry tools); summaries and other one-off requests keep Pi's limit
    if (Array.isArray(p.tools) && p.tools.length && typeof limit === "number" && typeof p.max_tokens === "number" && p.max_tokens < limit)
      out.max_tokens = limit;
    const prim = active.length ? byId(active[0]) : undefined;
    if (prim) {
      const budget = Math.max(...active.map((id) => byId(id)?.thinkingBudget ?? 0));
      Object.assign(out, prim.sampling, budget > 0 ? { thinking_budget_tokens: budget } : {});
    }
    return out.max_tokens === p.max_tokens && !prim ? undefined : out;
  });

  pi.on("tool_result", async (event) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    const out = textOf(event.content);
    if (run.toolText.length < 400_000) run.toolText += "\n" + out;
    const name = event.toolName;
    if ((name === "write" || name === "edit") && typeof input.path === "string") {
      const p = absPath(input.path);
      run.written.add(p);
      run.lastWrite.set(p, ++run.seq);
    }
    if (name === "pyrun" && typeof input.path === "string") {          // running a script verifies it
      const p = absPath(input.path);
      if (!/^FAIL/m.test(out) && !/no such file/.test(out)) run.verifiedOk.set(p, ++run.seq);
    }
    if (name === "verify" && typeof input.path === "string") {
      const p = absPath(input.path);
      const ok = /^(OK|PASS|VERIFIED|RAN: exit code 0)|verification is COMPLETE/m.test(out) && !/^FAIL/m.test(out);
      if (ok) { run.verifiedOk.set(p, ++run.seq); run.verifyPassed = true; }
      else run.verifiedOk.delete(p);
    }
    if (name === "vote" && !event.isError) {
      run.voted = true;
      if (/\(STRONG\)/.test(out)) run.strongVote = true;
    }
    return undefined;
  });

  pi.on("message_end", async (event) => {
    const m = event.message as { role?: string; content?: unknown };
    if (m?.role === "assistant") {
      const t = textOf(m.content).trim();
      if (t) run.finalText = t;
    }
    return undefined;
  });

  pi.on("agent_before_settle", async (event) => {
    if (event.outcome !== "completed" || run.gates >= MAX_GATES || !run.prompt) return undefined;
    const issues: string[] = [];
    // 1. every written source file must have passed verify after its last change
    const unverified = [...run.written].filter(
      (p) => p.startsWith(cwd + "/") && VERIFIABLE.has(extname(p).toLowerCase()) &&      // project files only, not /tmp scratch
        !((run.verifiedOk.get(p) ?? 0) > (run.lastWrite.get(p) ?? 0)),
    );
    if (unverified.length)
      issues.push(`These files were written but have not passed verify since their last change: ${unverified.join(", ")}. Call verify on each and fix them until they pass.`);
    // 2. math answers need a vote (accuracy-first policy)
    const needVote = active.some((id) => byId(id)?.vote?.auto);
    if (needVote && !skipVoteOnce && !run.voted && /ANSWER\s*:/i.test(run.finalText))
      issues.push("Accuracy check required: call vote with the complete problem statement, compare its majority answer with yours, and fix any disagreement before giving the final answer.");
    // 3. hardware addresses in the answer must come from a tool result (or the user's prompt)
    if (active.some((id) => id === "c99" || id.startsWith("asm-"))) {
      const seen = (run.toolText + "\n" + run.prompt).toLowerCase();
      const hex = [...new Set((run.finalText.match(/0x[0-9a-fA-F]{6,8}\b/g) ?? []).map((h) => h.toLowerCase()))];
      const norm = (h: string) => h.replace(/^0x0*/, "");
      const missing = hex.filter((h) => !new RegExp(`0x0*${norm(h)}\\b`).test(seen));
      if (missing.length)
        issues.push(`These addresses/values in your answer did not appear in any tool result: ${missing.slice(0, 6).join(", ")}. Check each with esp_reg / isa / kb_search, correct it, or mark it as unverified.`);
    }
    if (!issues.length) return undefined;
    run.gates += 1;
    issues.push("After fixing this, restate your complete final answer (not just the check result), with the ANSWER: line if the question asked for one.");
    return {
      entries: [...(event.entries ?? []), { type: "custom_message", customType: "cartridge-gate", content: issues.join("\n"), display: false }],
      continue: true,
    };
  });

  pi.on("agent_settled", async (event) => {
    const r = run;
    skipVoteOnce = false;
    if ((event as { aborted?: boolean }).aborted || process.env.CART_NO_CASEBOOK === "1") return;
    if (!active.length || !r.finalText || !(r.verifyPassed || r.strongVote)) return;
    try {
      const dir = join(DATA, active[0], "casebook");
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const body = `# Solved case (${active.join("+")}, ${new Date().toISOString().slice(0, 10)})\n\n## Question\n${r.prompt.slice(0, 1500)}\n\n## Verified answer\n${r.finalText.slice(0, 3500)}\n`;
      writeFileSync(join(dir, `${stamp}.md`), body);
    } catch {
      // the casebook is best-effort
    }
  });

  // fold old tool output in chunks of 8 once the context is ~60% full; the fold point only moves every
  // 8 tool results, so the cached prefix stays valid in between. The estimate is taken over the unfolded
  // messages plus the system prompt, so folding never lowers it and a fold is never undone by the next request.
  pi.on("context", async (event, ctx) => {
    const msgs = event.messages as Array<{ role?: string; toolName?: string; content?: unknown }>;
    const window = ctx?.model?.contextWindow ?? 24_576;
    let prompt = 0;
    try { prompt = ctx.getSystemPrompt().length; } catch { /* no prompt available: messages only */ }
    const est = (prompt + msgs.reduce((n, m) => n + JSON.stringify(m.content ?? "").length, 0)) / 3.5;
    if (est < FOLD_AT * window) return undefined;
    const idx = msgs.map((m, i) => (m.role === "toolResult" ? i : -1)).filter((i) => i >= 0);
    const cut = Math.floor((idx.length - 6) / 8) * 8;
    if (cut <= 0) return undefined;
    for (const i of idx.slice(0, cut)) {
      const m = msgs[i];
      const t = textOf(m.content).replace(/\s+/g, " ").slice(0, 240);
      m.content = [{ type: "text", text: `[old ${m.toolName ?? "tool"} output folded to save context: ${t} ...]` }];
    }
    return { messages: msgs };
  });
}

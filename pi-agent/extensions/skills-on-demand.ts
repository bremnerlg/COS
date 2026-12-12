/**
 * skills-on-demand: keeps installed skills out of the system prompt until a prompt needs them.
 *  - Every skill listed in the prompt costs tokens on every request, and the local model has a small window. A skill
 *    is listed only after a user prompt of the session names it or one of the phrases in its description's
 *    "Triggers:" list (or the first word of its name, e.g. "omarchy"). From then on it stays listed for the session,
 *    so the prompt changes at most once per skill and the cached prefix stays valid.
 *  - The prompt is edited as text: other extensions return a whole system prompt, after which Pi ignores changes to
 *    its prompt options, so text works in any load order.
 *  - /skill:name keeps working: Pi loads a skill named that way by itself.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const unescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** the phrases that call for a skill: its "Triggers:" list and the first word of its name */
export function skillPhrases(name: string, description: string): string[] {
  const d = unescape(description);
  const m = d.match(/Triggers?:\s*([\s\S]*)$/i);
  const listed = m ? m[1].split(/[,;\n]/).map((t) => t.trim().replace(/[.\s]+$/, "").replace(/^["']|["']$/g, "")) : [];
  return [...new Set([...listed, name.split("-")[0], name].map((t) => t.toLowerCase()).filter((t) => t.length >= 3))];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const mentions = (prompt: string, phrase: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(phrase)}([^\\p{L}\\p{N}]|$)`, "iu").test(prompt);

/** the system prompt with only the wanted skills listed (no skills section at all when none is wanted) */
export function keepSkills(prompt: string, wanted: Set<string>): string {
  const sec = prompt.match(/\n*<skills>[\s\S]*?<\/skills>\n?/);
  if (!sec) return prompt;
  const entries = [...sec[0].matchAll(/[ \t]*<skill>[\s\S]*?<\/skill>\n?/g)];
  const kept = entries.filter((e) => wanted.has((e[0].match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? "").trim()));
  if (kept.length === entries.length) return prompt;
  if (!kept.length) return prompt.replace(sec[0], sec[0].startsWith("\n") && sec[0].endsWith("\n") ? "\n" : "");
  let body = sec[0];
  for (const e of entries) if (!kept.includes(e)) body = body.replace(e[0], "");
  return prompt.replace(sec[0], body);
}

/** name and description of each skill listed in a system prompt */
export function listedSkills(prompt: string): Array<{ name: string; description: string }> {
  const sec = prompt.match(/<skills>[\s\S]*?<\/skills>/)?.[0] ?? "";
  return [...sec.matchAll(/<skill>[\s\S]*?<\/skill>/g)].map((e) => ({
    name: (e[0].match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? "").trim(),
    description: e[0].match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? "",
  }));
}

export default function (pi: ExtensionAPI) {
  let wanted = new Set<string>();
  pi.on("session_start", async () => { wanted = new Set(); });
  pi.on("before_agent_start", async (event) => {
    const prompt = event.systemPrompt;
    const skills = listedSkills(prompt);
    if (!skills.length) return undefined;
    const text = event.messageType === "user" ? event.prompt ?? "" : "";
    for (const s of skills) if (!wanted.has(s.name) && skillPhrases(s.name, s.description).some((p) => mentions(text, p))) wanted.add(s.name);
    const out = keepSkills(prompt, wanted);
    return out === prompt ? undefined : { systemPrompt: out };
  });
}

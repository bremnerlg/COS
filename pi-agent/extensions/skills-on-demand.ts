/**
 * skills-on-demand: keeps installed skills out of the system prompt and offers each one when a prompt needs it.
 *  - Every skill listed in the prompt costs tokens on every request, and the local model has a small window. The
 *    skills section is always removed from the system prompt, so the prompt is the same for the whole session (a
 *    changed prompt makes the server read the whole conversation again).
 *  - A skill is offered once per session, as a hidden note sent with the first prompt that names it or one of the
 *    phrases in its description's "Triggers:" list (or the first word of its name, e.g. "omarchy"). The note has the
 *    skill's name, description and location, so the model can read its SKILL.md. Single common words from a
 *    trigger list (language, fonts, browser, ...) do not count: they occur in many prompts that need no skill.
 *  - The prompt is edited as text: other extensions return a whole system prompt, after which Pi ignores changes to
 *    its prompt options, so text works in any load order.
 *  - /skill:name keeps working: Pi loads a skill named that way by itself.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const unescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// single words from trigger lists that occur in many prompts that need no skill
const GENERIC = new Set(["language", "languages", "font", "fonts", "theme", "themes", "browser", "terminal", "editor",
  "monitor", "monitors", "idle", "reminder", "reminders", "screenshot", "screenshots", "gaps", "borders", "blur",
  "opacity", "animations", "backgrounds", "workspaces", "widgets", "the bar", "contribute", "suggestion"]);

/** the phrases that call for a skill: its "Triggers:" list (common single words left out) and the first word of its name */
export function skillPhrases(name: string, description: string): string[] {
  const d = unescape(description);
  const m = d.match(/Triggers?:\s*([\s\S]*)$/i);
  const listed = m ? m[1].split(/[,;\n]/).map((t) => t.trim().replace(/[.\s]+$/, "").replace(/^(and|or) /i, "").replace(/^["']|["']$/g, "")) : [];
  return [...new Set([...listed, name.split("-")[0], name].map((t) => t.toLowerCase()).filter((t) => t.length >= 3 && !GENERIC.has(t)))];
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

/** name, description and listing (the <skill> element) of each skill listed in a system prompt */
export function listedSkills(prompt: string): Array<{ name: string; description: string; entry: string }> {
  const sec = prompt.match(/<skills>[\s\S]*?<\/skills>/)?.[0] ?? "";
  return [...sec.matchAll(/<skill>[\s\S]*?<\/skill>/g)].map((e) => ({
    name: (e[0].match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? "").trim(),
    description: e[0].match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? "",
    entry: e[0],
  }));
}

/** the hidden note that offers skills to the model */
export function skillNote(entries: string[]): string {
  return "Skills that may help with this request. To use one, read its SKILL.md at the location given first and " +
    `follow it:\n<available_skills>\n${entries.join("\n")}\n</available_skills>`;
}

export default function (pi: ExtensionAPI) {
  let offered = new Set<string>();
  pi.on("session_start", async () => { offered = new Set(); });
  pi.on("session_compact", async () => { offered = new Set(); });     // the summary may have dropped the notes
  pi.on("before_agent_start", async (event) => {
    const prompt = event.systemPrompt;
    const skills = listedSkills(prompt);
    if (!skills.length) return undefined;
    const text = event.messageType === "user" ? event.prompt ?? "" : "";
    const fresh = skills.filter((s) => !offered.has(s.name) && skillPhrases(s.name, s.description).some((p) => mentions(text, p)));
    for (const s of fresh) offered.add(s.name);
    const out = keepSkills(prompt, new Set());
    return {
      systemPrompt: out,
      ...(fresh.length ? { message: { customType: "skill-note", content: skillNote(fresh.map((s) => s.entry)), display: false } } : {}),
    };
  });
}

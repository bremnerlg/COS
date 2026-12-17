/**
 * persona: the user's own rules in AGENTS.md (the persona section, and everything outside the cos:begin/end block
 * that install.sh manages) are what a small model forgets first: in the middle of the system prompt they sit thousands of
 * tokens away from the conversation, behind tool schemas and harness rules. This extension
 *  - takes them out of the AGENTS.md copy in the system prompt and places them last, right before the conversation,
 *    under a header saying they win over the generic style rules above;
 *  - if they contain a line starting with "Reminder:", appends that line to every user message sent to the model.
 *    The same text is added to every user message on every request, so the cached prompt prefix stays valid.
 *  - places the assistant's identity (identity.ts: the name of the model in use and the language style, formal
 *    British English by default) just before them, so the user's own rules can still override the style. /name shows
 *    or changes the name of the model in use.
 * The prompt is edited as text: other extensions return a whole system prompt, after which Pi ignores changes to its
 * prompt options, so text works in any load order. A file without the markers keeps its rules where they are.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Identity, identityText, loadIdentity, saveName, validName } from "./identity.ts";

export const BEGIN = "<!-- cos:begin -->";
export const END = "<!-- cos:end -->";
// the persona section inside the block: identity and response style, the user's own version kept by install.sh
export const PERSONA_BEGIN = "<!-- persona:";
export const PERSONA_END = "<!-- /persona -->";

/** the block without its persona section, and the persona text ("" when there is none) */
export function splitPersona(block: string): { block: string; persona: string } {
  const b = block.indexOf(PERSONA_BEGIN), e = block.indexOf(PERSONA_END);
  if (b < 0 || e < b) return { block: block.trim(), persona: "" };
  const open = block.indexOf("\n", b);
  const persona = block.slice(open < 0 || open > e ? e : open + 1, e).trim();
  return { block: (block.slice(0, b) + block.slice(e + PERSONA_END.length)).trim(), persona };
}
const HEADER =
  "The user's own standing rules. Follow them in every reply; where an instruction above says otherwise about " +
  "identity, address, tone or how a reply ends, these rules win.";

/** the system prompt with the identity and then the user's rules at the end, and the rules ("" when there are none) */
export function placeRules(prompt: string, id?: Identity): { prompt: string; rules: string } {
  const re = /(<project_instructions[^>]*>\n)([\s\S]*?)(\n<\/project_instructions>)/g;
  let rules = "";
  const out = prompt.replace(re, (all, open: string, body: string, close: string) => {
    const b = body.indexOf(BEGIN), e = body.indexOf(END);
    if (b < 0 || e < b) return all;
    const { block, persona } = splitPersona(body.slice(b + BEGIN.length, e));
    const own = [persona, (body.slice(0, b) + "\n" + body.slice(e + END.length)).trim()].filter(Boolean).join("\n\n");
    if (own) rules = rules ? `${rules}\n\n${own}` : own;
    return open + block + close;
  });
  let tail = id ? `\n\n<identity>\n${identityText(id)}\n</identity>` : "";
  if (rules) tail += `\n\n<user_rules>\n${HEADER}\n\n${rules}\n</user_rules>`;
  return { prompt: tail ? out.trimEnd() + tail : out, rules };
}

/** the rules' "Reminder:" line, or "" */
export const reminderOf = (rules: string) => rules.split("\n").map((l) => l.trim()).find((l) => /^Reminder:/i.test(l)) ?? "";

type Part = { type?: string; text?: string };
type Msg = { role?: string; content?: string | Part[] };

/** user messages with the reminder appended (a copy; other messages untouched) */
export function remind(messages: Msg[], reminder: string): Msg[] {
  const tail = `\n\n(${reminder})`;
  return messages.map((m) => {
    if (m.role !== "user") return m;
    if (typeof m.content === "string") return { ...m, content: m.content + tail };
    if (!Array.isArray(m.content)) return m;
    const parts = m.content.map((p) => ({ ...p }));
    const last = [...parts].reverse().find((p) => p.type === "text");
    if (last) last.text = (last.text ?? "") + tail;
    else parts.push({ type: "text", text: tail.trimStart() });
    return { ...m, content: parts };
  });
}

export default function (pi: ExtensionAPI) {
  let reminder = "";
  pi.on("before_agent_start", async (event, ctx) => {
    const { prompt, rules } = placeRules(event.systemPrompt, loadIdentity(ctx?.model?.id));
    reminder = reminderOf(rules);
    return prompt === event.systemPrompt ? undefined : { systemPrompt: prompt };
  });
  pi.registerCommand("name", {
    description: "Show or change the name of the model in use (it answers to it, and the voice wakes on it)",
    handler: async (args, ctx) => {
      const model = ctx.model?.id;
      if (!model) { ctx.ui.notify("no model is selected", "warning"); return; }
      const id = loadIdentity(model);
      const name = args.trim();
      if (!name) { ctx.ui.notify(id.name ? `my name is ${id.name} (/name NEW to change it)` : "no name yet: /name NAME gives me one", "info"); return; }
      if (!validName(name)) { ctx.ui.notify("a name is 1 to 30 letters, digits, spaces or hyphens", "warning"); return; }
      saveName(model, name);
      ctx.ui.notify(`my name is now ${name}`, "info");
    },
  });
  pi.on("context", async (event) => {
    if (!reminder) return undefined;
    return { messages: remind(event.messages as Msg[], reminder) as never };
  });
}

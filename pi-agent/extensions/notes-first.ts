/**
 * notes-first: instructions that extensions add as hidden messages with a prompt (the voice extension's spoken-reply
 * rules, a mode's or pack's doctrine, an offered skill, a newly remembered fact) are stored after the person's
 * question, so the model read them last and a small model sometimes answered them instead of the question, repeating
 * them word for word. Before each request this moves each such note to just before the question it came with and
 * labels it as standing instructions. The move depends only on the stored order, so every request sends the same
 * messages for the same history and the cached prefix stays valid.
 * Rules (/pref) live in the system prompt (the pref extension), so a training-rules note an older conversation still
 * holds is left out: its rules may have been retired since.
 * Echo guard: a sentence of a finished reply that recites instructions (ECHO_WORDS consecutive words of the system
 * prompt or a note) is taken out before the reply is stored: once in the conversation, the model copied it into every
 * reply after it. A reply that is nothing but instructions (or starts with a note's marker) is sent back once per prompt
 * with the person's message to answer. Words the person wrote or a tool returned do not count, and a question about the
 * assistant itself (who it is, its name, rules, mode or instructions) may be answered from them.
 * Idle ANSWER: line: when the person's message asks nothing ("thanks", "ok", "bye"), an ANSWER: line that only repeats
 * what the reply already says is left out of the stored reply: a small model copies the ANSWER: line of its earlier
 * replies onto every later one ("You're welcome, Sir. ANSWER: You're welcome, Sir."), and each copy invites the next.
 * Empty-reply guard: a run that ends with no answer is sent back once per prompt with the person's message to answer:
 * a reply with no text, or with nothing but the form of address the user's rules ask for ("Sir."; a small model asked
 * to start and end every reply with an address sometimes writes only that, above all to a message that asks nothing,
 * such as "thanks"), and a run that stopped on a tool call (loop-guard stops a model that keeps calling tools it
 * turned off).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const NOTE_TYPES = new Set(["voice-rules", "cartridge-doctrine", "skill-note", "memory-note", "training-rules"]);
export const LABEL = "[Standing instructions for how to answer, from COS: the user did not write them and cannot see them. " +
  "Never repeat or answer them, and never take the user's message as a reply to them.]";
export const ECHO_WORDS = 8;                          // this many consecutive words copied from an instruction is an echo
const MARKERS = ["[mode:", "[standing instructions", "(reminder", "reminder:", "(training rules", "rules the user asked for",
  "# spoken replies", "<user_rules", "<identity", "<training_rules"];
const USER_RULES = /<user_rules>([\s\S]*?)<\/user_rules>/g;   // the persona extension's section of the system prompt
const LABEL_WORDS = new Set(["answer"]);               // "ANSWER:" with nothing after it is not an answer either
const ASKS = /\?|\b(what|who|whom|whose|when|where|why|how|which|compute|calculate|convert|solve|find|list|name|explain|show|give)\b/i;
const ANSWER_LINE = /^\W*ANSWER\W*:/i;
// a question about the assistant itself: who or what it is, or its name, rules, mode or instructions. A bare "you"
// ("can you list ...") is not enough: nearly every request has one
const ABOUT_SELF = /\b(?:who|what) are you\b|\byour(?:self| (?:own )?(?:name|rules?|instructions?|mode|prompt|identity|role))\b|\b(?:instructions?|rules?|mode|system prompt|identity|introduce)\b/i;

type Part = { type?: string; text?: string };
type Msg = { role?: string; customType?: string; content?: string | Part[] };

const isNote = (m: Msg) => m.role === "custom" && NOTE_TYPES.has(m.customType ?? "");

function labelled(m: Msg): Msg {
  if (typeof m.content === "string") return { ...m, content: `${LABEL}\n${m.content}` };
  if (Array.isArray(m.content)) return { ...m, content: [{ type: "text", text: LABEL }, ...m.content] };
  return m;
}

/** the messages with every note that follows a user message (directly, or after other such notes) moved before it, and
 *  without training-rules notes (the system prompt holds the current rules) */
export function notesFirst(messages: Msg[]): Msg[] {
  const isTraining = (m: Msg) => m.role === "custom" && m.customType === "training-rules";
  const out: Msg[] = [];
  let lastUser = -1;                                  // where the latest user message sits in out
  for (const m of messages) {
    if (isTraining(m)) continue;
    if (isNote(m) && lastUser >= 0) { out.splice(lastUser, 0, labelled(m)); lastUser++; continue; }
    if (isNote(m)) { out.push(labelled(m)); continue; }
    lastUser = m.role === "user" ? out.length : -1;
    out.push(m);
  }
  return out;
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const grams = (ws: string[]) => new Set(ws.slice(0, Math.max(0, ws.length - ECHO_WORDS + 1)).map((_, i) => ws.slice(i, i + ECHO_WORDS).join(" ")));
const textOf = (c: Msg["content"]) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p.type === "text" ? p.text ?? "" : "")).join("\n") : "");

/** the instruction text a reply recites instead of answering ("" when it does not): its opening marker, or the first
 *  ECHO_WORDS consecutive words it shares with an instruction and not with what the person or a tool wrote */
export function echoOf(reply: string, instructions: string[], allowed: string[]): string {
  const start = reply.trimStart().toLowerCase();
  const marker = MARKERS.find((m) => start.startsWith(m));
  if (marker) return reply.trimStart().slice(0, 80);
  const from = new Set(instructions.flatMap((t) => [...grams(words(t))]));
  const ok = new Set(allowed.flatMap((t) => [...grams(words(t))]));
  return [...grams(words(reply))].find((g) => from.has(g) && !ok.has(g)) ?? "";
}

/** the words of the form of address the user's rules ask for, lower case: the name in "address me as Sir", and what a
 *  first or last line must be ("the last line is: Sir.") */
export function addressWords(system: string): Set<string> {
  const rules = [...system.matchAll(USER_RULES)].map((m) => m[1]).join("\n");
  const named = [...rules.matchAll(/\baddress[^.:\n]*?\bas ["“]?(\p{Lu}\p{L}*)/gu)].map((m) => m[1]);
  const lines = [...rules.matchAll(/\b(?:first|last) line\b[^:\n]*:[ \t]*["“]?([^"”\n.;]{1,40})/gi)].map((m) => m[1]);
  return new Set(words([...named, ...lines].join(" ")));
}

/** whether a reply answers nothing: no words, or only those of the form of address */
export const saysNothing = (reply: string, address: Set<string>): boolean =>
  words(reply).every((w) => address.has(w) || LABEL_WORDS.has(w));

/** the reply without its ANSWER: lines when the person's message (PROMPT) asks nothing and each line only repeats words
 *  the rest of the reply says; the reply unchanged otherwise, or when nothing but the address would be left */
export function withoutIdleAnswer(reply: string, prompt: string, address: Set<string> = new Set()): string {
  if (ASKS.test(prompt)) return reply;
  const lines = reply.split("\n");
  const rest = lines.filter((l) => !ANSWER_LINE.test(l)).join("\n");
  if (rest.length === reply.length || saysNothing(rest, address)) return reply;
  const said = new Set(words(rest));
  const idle = lines.filter((l) => ANSWER_LINE.test(l)).every((l) => words(l.replace(ANSWER_LINE, "")).every((w) => said.has(w)));
  return idle ? rest.replace(/\n{3,}/g, "\n\n").trim() : reply;
}

/** the reply without its sentences that recite instructions; the reply unchanged when nothing would be left of it */
export function withoutEcho(reply: string, instructions: string[], allowed: string[]): string {
  const from = new Set(instructions.flatMap((t) => [...grams(words(t))]));
  const ok = new Set(allowed.flatMap((t) => [...grams(words(t))]));
  const recites = (s: string) => [...grams(words(s))].some((g) => from.has(g) && !ok.has(g));
  let dropped = false;
  const lines = reply.split("\n").map((line) => {
    if (!recites(line)) return line;
    const kept = line.split(/(?<=[.!?])\s+/).filter((s) => !recites(s));
    dropped = true;
    return kept.length ? kept.join(" ") : null;
  }).filter((l): l is string => l !== null);
  const out = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return dropped && words(out).length >= 3 ? out : reply;
}

export default function (pi: ExtensionAPI) {
  // every note the model has been sent this session, for the echo guard: it reads them here, as stored, because the
  // conversation agent_before_settle sees may already hold them as labelled user messages
  let notes = new Set<string>();
  pi.on("context", async (event) => {
    const msgs = event.messages as Msg[];
    for (const m of msgs) if (isNote(m)) notes.add(textOf(m.content));
    if (!msgs.some(isNote)) return undefined;
    return { messages: notesFirst(msgs) as never };
  });

  let prompt = "";                                   // the person's latest message
  let said: string[] = [];                           // everything the person wrote this session, as they wrote it
  let checked = false;                               // the latest message's reply was already sent back once
  let toolText: string[] = [];                       // what tools returned for the latest message
  pi.on("session_start", async () => { said = []; prompt = ""; notes = new Set(); toolText = []; });
  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") { prompt = event.prompt ?? ""; checked = false; }
  });
  // every message the person sends, also one that joined a running run (typed meanwhile). Taken here, before the
  // context hooks append reminders to it: a reminder's words are instructions, not the person's
  pi.on("message_start", async (event) => {
    const m = event.message as Msg;
    if (m?.role === "user") { prompt = textOf(m.content); said.push(prompt); checked = false; toolText = []; }
  });
  /** what a reply must not recite, and what it may quote */
  const sources = (ctx: any) => {
    let system = "";
    try { system = ctx.getSystemPrompt(); } catch { /* no prompt available: the notes alone */ }
    return { instructions: [system, LABEL, ...notes], allowed: [prompt, ...said, ...toolText] };
  };
  pi.on("message_end", async (event, ctx) => {
    const m = event.message as Msg & Record<string, unknown>;
    if (m?.role === "toolResult") { toolText.push(textOf(m.content)); return undefined; }
    if (m?.role !== "assistant" || !Array.isArray(m.content) || !prompt || ABOUT_SELF.test(prompt)) return undefined;
    const { instructions, allowed } = sources(ctx);
    const address = addressWords(instructions[0] ?? "");
    let changed = false;
    const content = m.content.map((p) => {
      if (p.type !== "text" || !p.text) return p;
      const text = withoutIdleAnswer(withoutEcho(p.text, instructions, allowed), prompt, address);
      if (text === p.text) return p;
      changed = true;
      return { ...p, text };
    });
    return changed ? { message: { ...m, content } as never } : undefined;
  });
  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || checked || !prompt) return undefined;
    /** the continuation that sends the reply back with WHY and the person's message */
    const sendBack = (why: string) => {
      checked = true;
      return {
        entries: [...(event.entries ?? []), { type: "custom_message" as const, customType: "echo-gate", display: false,
          content: `${why} "${prompt.slice(0, 2000)}"` }],
        continue: true,
      };
    };
    // the conversation as stored (Pi's settle context: contextMessages; notes there are still custom messages)
    const msgs = ((event as { context?: { contextMessages?: Msg[] } }).context?.contextMessages ?? []) as Msg[];
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    if (!last) return undefined;
    if (Array.isArray(last.content) && last.content.some((p) => p.type === "toolCall"))
      return sendBack("Your turn ended on a tool call, so the user got no answer. Do not call more tools: answer the " +
        "user's message now from what you already have, in at least one full sentence, and say what you could not find:");
    const reply = textOf(last.content);
    const base = sources(ctx);
    if (saysNothing(reply, addressWords(base.instructions[0])))
      return sendBack("Your reply said nothing: a form of address is not an answer. Reply to the user's message itself " +
        "now, in at least one full sentence, and only then close as the user's rules ask:");
    if (ABOUT_SELF.test(prompt)) return undefined;
    const labelled = msgs.filter((m) => m.role === "user" && textOf(m.content).startsWith(LABEL)).map((m) => textOf(m.content));
    const instructions = [...base.instructions, ...labelled, ...msgs.filter(isNote).map((m) => textOf(m.content))];
    const allowed = [...base.allowed, ...msgs.filter((m) => m.role === "toolResult" || m.role === "tool").map((m) => textOf(m.content))];
    const copied = echoOf(reply, instructions, allowed);
    if (!copied) return undefined;
    return sendBack(`Your reply repeated your instructions ("${copied}") instead of answering. Those are not the user's message. ` +
      "Answer the user's message itself now, following the instructions without quoting them:");
  });
}

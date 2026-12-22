/**
 * notes-first: instructions that extensions add as hidden messages with a prompt (the voice extension's spoken-reply
 * rules, a mode's or pack's doctrine, an offered skill, a newly remembered fact) are stored after the person's
 * question, so the model read them last and a small model sometimes answered them instead of the question, repeating
 * them word for word. Before each request this moves each such note to just before the question it came with and
 * labels it as standing instructions. The move depends only on the stored order, so every request sends the same
 * messages for the same history and the cached prefix stays valid.
 * Training rules live in the system prompt (the training extension), so a training-rules note an older conversation
 * still holds is left out: its rules may have been retired since.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const NOTE_TYPES = new Set(["voice-rules", "cartridge-doctrine", "skill-note", "memory-note", "training-rules"]);
export const LABEL = "[Standing instructions for how to answer. They are not the user's question: never repeat or answer them.]";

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

export default function (pi: ExtensionAPI) {
  pi.on("context", async (event) => {
    const msgs = event.messages as Msg[];
    if (!msgs.some(isNote)) return undefined;
    return { messages: notesFirst(msgs) as never };
  });
}

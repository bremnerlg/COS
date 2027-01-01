/**
 * memory: persistent memory file for Pi.
 *
 * Reads memory.md in Pi's folder (PI_CODING_AGENT_DIR, which cos sets) once per session and adds it to the system
 * prompt after the project context, so facts persist across sessions (unless Options › Memory & keepsakes ›
 * Persistent memory is off, read at each session's start), followed by the date the session started
 * (Pi itself gives the model no date). The prompt stays the same for the whole session: a changed prompt makes the
 * model server read the whole conversation again. For the current time the model runs date (SYSTEM.md says so).
 *
 * Commands:
 *   /remember <fact>   Append a fact to the memory file; the running session gets it as a hidden note
 *   /recall            Show the current memory file contents
 *
 * Installed by COS install.sh (step_files copies pi-agent/ to COS's Pi folder).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { get } from "./options/settings.ts";

const MEMORY_PATH = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "memory.md");

function ensureMemoryFile(): void {
  const dir = dirname(MEMORY_PATH);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(MEMORY_PATH)) {
    writeFileSync(
      MEMORY_PATH,
      "# Persistent Memory\n\nAdd facts here that should persist across Pi sessions.\n",
    );
  }
}

function readMemory(): string {
  ensureMemoryFile();
  return readFileSync(MEMORY_PATH, "utf8");
}

function appendMemory(fact: string): void {
  ensureMemoryFile();
  appendFileSync(MEMORY_PATH, `- ${fact}\n`);
}

/** "This session started on Saturday, 19 December 2026 (time zone America/Toronto)." for the given moment */
export function sessionDate(now: Date, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone }).format(now);
  return `This session started on ${day} (time zone ${timeZone}).`;
}

/** the system prompt with the memory, then the session's date line, after the project context (at the end when there
 * is none) */
export function withMemory(prompt: string, memory: string, date = ""): string {
  const section = `<memory>\n${memory.trim()}\n</memory>` + (date ? `\n\n${date}` : "");
  const end = prompt.indexOf("</project_context>");
  if (end < 0) return `${prompt}\n\n${section}`;
  const at = end + "</project_context>".length;
  return `${prompt.slice(0, at)}\n\n${section}${prompt.slice(at)}`;
}

export default function memoryExtension(pi: ExtensionAPI) {
  let memory = "";
  let date = "";                                     // fixed for the session, so the prompt does not change at midnight
  let remembering = true;                            // Options › Memory & keepsakes › Persistent memory, per session
  pi.on("session_start", async () => {
    remembering = get("memory.remember") !== false;
    memory = remembering ? readMemory() : "";
    date = sessionDate(new Date());
  });

  pi.on("before_agent_start", async (event) => {
    if (remembering && !memory) memory = readMemory();
    if (!date) date = sessionDate(new Date());
    return { systemPrompt: withMemory(event.systemPrompt, memory, date) };
  });

  // /remember <fact> — append a fact to persistent memory
  pi.registerCommand("remember", {
    description: "Add a fact to persistent memory (usage: /remember <fact>)",
    handler: async (args, ctx) => {
      const fact = args.trim();
      if (!fact) {
        ctx.ui.notify("Usage: /remember <fact>", "warn");
        return;
      }
      appendMemory(fact);
      pi.sendMessage({ customType: "memory-note", content: `Remembered (persistent memory): ${fact}`, display: false },
        { deliverAs: "nextTurn" });
      ctx.ui.notify(`Remembered: ${fact}`, "info");
    },
  });

  // /recall — show the current memory file
  pi.registerCommand("recall", {
    description: "Show the current persistent memory file",
    handler: async (_args, ctx) => {
      ctx.ui.notify(readMemory(), "info");
    },
  });
}

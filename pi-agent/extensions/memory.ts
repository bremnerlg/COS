/**
 * memory: persistent memory file for Pi.
 *
 * Reads memory.md in Pi's folder (PI_CODING_AGENT_DIR, which cos sets) and injects it into the system prompt at the
 * start of every agent run, so facts persist across sessions.
 *
 * Commands:
 *   /remember <fact>   Append a fact to the memory file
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

export default function memoryExtension(pi: ExtensionAPI) {
  // Inject the memory file into the system prompt at the start of each run.
  pi.on("before_agent_start", async (event, ctx) => {
    const memory = readMemory();
    return {
      systemPrompt: `# Persistent Memory\n\n${memory}\n\n---\n\n${event.systemPrompt}`,
    };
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
      ctx.ui.notify(`Remembered: ${fact}`, "info");
    },
  });

  // /recall — show the current memory file
  pi.registerCommand("recall", {
    description: "Show the current persistent memory file",
    handler: async (_args, ctx) => {
      const memory = readMemory();
      ctx.ui.notify(memory, "info");
    },
  });
}

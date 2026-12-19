// Tests for pi-agent/extensions/memory.ts: where the memory and the session's date go in the system prompt.
// Run: node --test tests/memory_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "memory-"));
const { sessionDate, withMemory } = await import("../pi-agent/extensions/memory.ts");

test("the date line names the weekday, the date and the time zone of that moment there", () => {
  const moment = new Date("2026-12-19T04:30:00Z");               // still the 18th in Toronto, the 19th in Berlin
  assert.equal(sessionDate(moment, "America/Toronto"), "This session started on Friday, 18 December 2026 (time zone America/Toronto).");
  assert.equal(sessionDate(moment, "Europe/Berlin"), "This session started on Saturday, 19 December 2026 (time zone Europe/Berlin).");
});

test("memory and the date follow the project context, or end the prompt when there is none", () => {
  const date = "This session started on Friday, 18 December 2026 (time zone UTC).";
  const withContext = withMemory("A\n<project_context>\nrules\n</project_context>\n<cwd>/h</cwd>", "- fact\n", date);
  assert.equal(withContext, `A\n<project_context>\nrules\n</project_context>\n\n<memory>\n- fact\n</memory>\n\n${date}\n<cwd>/h</cwd>`);
  assert.equal(withMemory("A", "- fact", date), `A\n\n<memory>\n- fact\n</memory>\n\n${date}`);
  assert.equal(withMemory("A", "- fact"), "A\n\n<memory>\n- fact\n</memory>");
});

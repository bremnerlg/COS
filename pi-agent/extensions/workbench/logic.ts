/**
 * workbench logic: what the esp_board tool and the /doctor, /bg and /notebook commands do, kept apart from Pi's
 * registration (index.ts) so it can be tested with a fake exec and a fake confirmation dialog.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { booksFolder, NOTEBOOK } from "../cartridges.ts";

export const CART_BIN = join(homedir(), ".local/share/cartridges/bin");
export const LOCAL_BIN = join(homedir(), ".local/bin");
export const IDF_ACTIVATE = join(homedir(), ".espressif/tools/activate_idf_v6.1.sh");
export const MAX_OUT = 5000;

/** The result of running a program: exit code, output, and whether it was killed (timeout or abort). */
export type Ran = { code: number; out: string; killed: boolean };
/** Runs a program with arguments for at most timeout ms. */
export type Exec = (cmd: string, args: string[], timeout: number) => Promise<Ran>;
/** What esp_board needs from its caller: a way to run programs and, when there is a user interface, to ask the user. */
export type Deps = { exec: Exec; hasUI: boolean; confirm: (title: string, message: string) => Promise<boolean> };
/** The esp_board tool's parameters. */
export type BoardParams = {
  action: "ports" | "build" | "flash" | "monitor";
  dir?: string;
  target?: string;
  port?: string;
  seconds?: number;
  until?: string;
  elf?: string;
};

/** Whether ESP-IDF v6.1 is installed (the esp_board tool is only offered then). */
export function idfInstalled(): boolean {
  return existsSync(IDF_ACTIVATE);
}

/** Output cut to MAX_OUT characters, with a note saying how much there was. */
export function clip(t: string): string {
  const s = t.trim() || "(no output)";
  return s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n...[output truncated: ${s.length} chars]` : s;
}

/** A program's output, cut to MAX_OUT, then a note when it failed or was killed (after the cut, so it is never lost). */
function report(cmd: string, r: Ran, timeout: number): string {
  if (r.killed) return `${clip(r.out)}\n[${cmd} was killed (timeout ${timeout / 1000} s or abort); output may be incomplete]`;
  return r.code === 0 ? clip(r.out) : `${clip(r.out)}\n[${cmd} exit code ${r.code}]`;
}

/**
 * Run one esp_board action. Flashing first describes what it will do (chip, port, image and size) and asks the user;
 * without a user interface, or when the user says no, nothing is written to the board.
 */
export async function espBoard(p: BoardParams, d: Deps): Promise<string> {
  const board = join(CART_BIN, "esp-board");
  const port = p.port ? ["--port", p.port] : [];
  if (p.action !== "ports" && p.action !== "monitor" && !p.dir) return `esp_board ${p.action} needs dir: the ESP-IDF project folder`;
  if (p.action === "ports") return report("esp-board", await d.exec(board, ["ports"], 120_000), 120_000);
  if (p.action === "build") {
    const args = ["build", p.dir!, ...(p.target ? ["--target", p.target] : [])];
    return report("esp-board", await d.exec(board, args, 900_000), 900_000);
  }
  if (p.action === "monitor") {
    const seconds = Math.min(Math.max(p.seconds ?? 10, 1), 120);
    const args = ["monitor", ...port, "--seconds", String(seconds), ...(p.until ? ["--until", p.until] : []), ...(p.elf ? ["--elf", p.elf] : [])];
    return report("esp-board", await d.exec(board, args, (seconds + 30) * 1000), (seconds + 30) * 1000);
  }
  const desc = await d.exec(board, ["describe", p.dir!, ...port], 120_000);
  if (desc.code !== 0) return report("esp-board", desc, 120_000);
  const what = desc.out.trim();
  if (!d.hasUI) return `Not flashed: flashing needs the user's yes, and there is no one to ask here. Ask the user to flash in COS or the panel. It would ${what}.`;
  if (!(await d.confirm("Flash the ESP32 board?", what))) return `Not flashed: the user said no. It would ${what}.`;
  return report("esp-board", await d.exec(board, ["flash", p.dir!, ...port], 300_000), 300_000);
}

/** /doctor: cos-doctor's report (its exit code is the number of problems, so a non-zero code is not an error here). */
export async function doctor(exec: Exec, online: boolean): Promise<string> {
  const r = await exec(join(LOCAL_BIN, "cos-doctor"), online ? ["--online"] : [], 180_000);
  return r.killed ? `${r.out}\n[cos-doctor did not finish]` : r.out.trim() || `cos-doctor exit code ${r.code}`;
}

/** /bg QUESTION: queue a background research job and say how its answer arrives. */
export async function background(exec: Exec, question: string): Promise<string> {
  if (!question.trim()) return "Usage: /bg QUESTION (COS researches it in the background and saves the answer in your notebook)";
  const r = await exec(join(LOCAL_BIN, "cos-job"), ["add", question.trim()], 30_000);
  if (r.code !== 0) return `cos-job failed: ${r.out.trim()}`;
  return `Queued as ${r.out.trim()}. A notification comes when the answer is saved; cos-job list shows the queue.`;
}

export const NOTES_SHOWN = 15;
// the notes /notebook last listed, by path: /notebook forget N deletes the note the person saw as N, even when a newer
// note has been saved since and the list would number them differently now
let lastShown: string[] = [];

/** The notebook's notes, newest first: { path, title } with the title from the note's first heading. */
export function notes(books = booksFolder()): Array<{ path: string; title: string }> {
  const dir = books ? join(books, NOTEBOOK) : "";
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".md"))
    .map((f) => join(dir, f))
    .map((path) => ({ path, mtime: statSync(path).mtimeMs, first: readFileSync(path, "utf8").split("\n", 1)[0] }))
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ path, first }) => ({ path, title: `${(path.match(/Notebook (\d{4}-\d{2}-\d{2})/) ?? ["", ""])[1]}  ${first.replace(/^#\s*/, "")}` }));
}

/** /notebook: the newest notes, numbered; /notebook forget N deletes note N of the list /notebook last showed and
 *  updates kb. */
export async function notebook(exec: Exec, args: string, books = booksFolder()): Promise<string> {
  if (!books) return "No books folder is set (LOOKUP_BOOKS in ~/.config/cos/env), so there is no notebook.";
  const list = notes(books);
  const forget = args.trim().match(/^forget\s+(\d+)$/);
  if (forget) {
    const n = Number(forget[1]);
    const note = list.find((x) => x.path === lastShown[n - 1]);
    if (!lastShown.length) return "Run /notebook first: /notebook forget N deletes note N of the list it shows.";
    if (!note) return `There is no note ${n}: /notebook lists them.`;
    rmSync(note.path);
    lastShown[n - 1] = "";                                          // the other numbers still mean what was shown
    await exec(join(LOCAL_BIN, "books-index"), [], 120_000);
    return `Forgotten: ${note.title}`;
  }
  if (args.trim()) return "usage: /notebook (the newest notes) or /notebook forget N";
  lastShown = list.slice(0, NOTES_SHOWN).map((x) => x.path);
  if (!list.length) return `The notebook is empty. Answers that cite sources after a search are kept in ${join(books, NOTEBOOK)}.`;
  const shown = list.slice(0, NOTES_SHOWN).map((x, i) => `${i + 1}. ${x.title}`);
  const more = list.length > NOTES_SHOWN ? `\n(${list.length - NOTES_SHOWN} older notes in ${join(books, NOTEBOOK)})` : "";
  return `Your notebook, newest first (/notebook forget N deletes one):\n${shown.join("\n")}${more}`;
}

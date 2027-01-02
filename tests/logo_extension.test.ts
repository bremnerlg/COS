// Tests for pi-agent/extensions/logo/: the startup-header COS logo, its four sizes and the fake Pi header.
// Run: node --test tests/logo_extension.test.ts
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const logo = await import("../pi-agent/extensions/logo/index.ts");
const art = await import("../pi-agent/extensions/logo/art.ts");
type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const pi = { on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]) };

const ESC = /\x1b\[[0-9;]*m/g;
const plain = (s: string) => s.replace(ESC, "");
const DOCS_ANSI = readFileSync(new URL("../docs/assets/cos-logo.ansi", import.meta.url), "utf8");

before(() => {
  (logo.default as unknown as (api: typeof pi) => void)(pi);
});

test("the largest variant is exactly docs/assets/cos-logo.ansi", () => {
  assert.equal(logo.VARIANTS[0].lines.join("\n") + "\n", DOCS_ANSI);
});

test("variants are half-block UTF-8 in the mark's white and reds, on a transparent background", () => {
  const allowed = new Set(["255;255;255", "255;44;44", "150;26;26"].flatMap((c) => [`38;2;${c}`, `48;2;${c}`]));
  assert.deepEqual(logo.VARIANTS.map((v: any) => [v.name, v.cols, v.rows]), [
    ["full", 40, 38], ["medium", 30, 28], ["compact", 22, 21], ["mini", 18, 17],
  ]);
  for (const v of logo.VARIANTS) {
    assert.equal(v.lines.length, v.rows);
    for (const line of v.lines) {
      assert.equal(plain(line).length, v.cols);
      assert.ok(line.endsWith("\x1b[0m"));
      for (const m of line.matchAll(/\x1b\[([0-9;]+)m/g)) {
        const code = m[1];
        if (code === "0" || code === "39" || code === "49") continue;
        assert.ok(allowed.has(code), `${v.name}: unexpected SGR ${code}`);
      }
    }
    const all = v.lines.join("\n");
    assert.match(all, /38;2;255;255;255/);
    assert.match(all, /38;2;255;44;44/);
    assert.match(all, /[▀▄█]/);
    assert.doesNotMatch(all, /48;2;0;0;0|38;2;0;0;0/);
  }
});

/** decode: the pixel rows a terminal would show for half-block lines (W, R, D or '.' per pixel) */
function decode(lines: string[]): string[] {
  const name: Record<string, string> = { "255;255;255": "W", "255;44;44": "R", "150;26;26": "D" };
  const rows: string[] = [];
  for (const line of lines) {
    let top = "", bottom = "", fg = ".", bg = ".";
    for (const m of line.matchAll(/\x1b\[([0-9;]+)m|([^\x1b])/gu)) {
      if (m[1] !== undefined) {
        const code = m[1];
        if (code === "0") { fg = "."; bg = "."; }
        else if (code === "39") fg = ".";
        else if (code === "49") bg = ".";
        else if (code.startsWith("38;2;")) fg = name[code.slice(5)];
        else if (code.startsWith("48;2;")) bg = name[code.slice(5)];
        continue;
      }
      const ch = m[2];
      if (ch === "█") { top += fg; bottom += fg; }
      else if (ch === "▀") { top += fg; bottom += bg; }
      else if (ch === "▄") { top += bg; bottom += fg; }
      else { top += bg; bottom += bg; }
    }
    rows.push(top, bottom);
  }
  return rows;
}

test("each size shows on the terminal exactly as its pixel grid, two-colour cells included", () => {
  const grids = [art.FULL, art.MEDIUM, art.COMPACT, art.MINI];
  logo.VARIANTS.forEach((v: any, i: number) => assert.deepEqual(decode(v.lines), grids[i], v.name));
  // a white pixel over a red one is one ▀ cell: white foreground, red background
  assert.deepEqual(decode(logo.pixelsToAnsi(["W.R", "RWD"])), ["W.R", "RWD"]);
  assert.match(logo.pixelsToAnsi(["W", "R"])[0], /38;2;255;255;255m\x1b\[48;2;255;44;44m▀/);
});

test("art.ts is what lib/logo_art.py builds from docs/assets/cos-mark.png", (t) => {
  if (spawnSync("magick", ["-version"]).status !== 0) return t.skip("ImageMagick (magick) is not installed");
  const r = spawnSync("python3", [new URL("../lib/logo_art.py", import.meta.url).pathname, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("the header picks the largest size that fits the terminal, and a wordmark when none does", () => {
  assert.deepEqual([60, 53, 52, 43, 42, 36, 35, 32, 31, 24].map((r) => logo.renderHeader(r, 100).length),
    [38, 38, 28, 28, 21, 21, 17, 17, 5, 5]);
  for (const r of [60, 43, 36, 32]) {
    const lines = logo.renderHeader(r, 100);
    for (const line of lines) assert.ok(line.startsWith(logo.INDENT));
    assert.ok(lines.every((l: string) => l.endsWith("\x1b[0m")));
  }
  // narrow terminals step down by width even when there are plenty of rows
  assert.equal(logo.renderHeader(60, 44).length, 38);
  assert.equal(logo.renderHeader(60, 43).length, 28);
  assert.equal(logo.renderHeader(60, 34).length, 28);
  assert.equal(logo.renderHeader(60, 33).length, 21);
  assert.equal(logo.renderHeader(60, 26).length, 21);
  assert.equal(logo.renderHeader(60, 25).length, 17);
  assert.equal(logo.renderHeader(60, 22).length, 17);
  assert.equal(logo.renderHeader(60, 21).length, 1);
  // the wordmark's block letters need 22 columns; narrower gets plain COS
  const mark = logo.renderHeader(24, 22);
  assert.equal(mark.length, 5);
  assert.match(plain(mark[0]), /████/);
  assert.match(mark[0], /38;2;255;255;255/);
  const tiny = logo.renderHeader(24, 21);
  assert.equal(tiny.length, 1);
  assert.equal(plain(tiny[0]).trim(), "COS");
});

test("session_start installs a resizable TUI header and does nothing outside TUI mode", async () => {
  const start = handlers.get("session_start") ?? [];
  assert.equal(start.length, 1);
  let factory: any;
  const ctx = { mode: "tui", ui: { setHeader: (f: any) => { factory = f; } } };
  await start[0]({ type: "session_start" }, ctx);
  assert.equal(typeof factory, "function");
  const tui = { terminal: { rows: 62, columns: 100 } };
  const header = factory(tui, {});
  assert.deepEqual(Object.keys(header).sort(), ["invalidate", "render"]);
  assert.equal(header.render(100).length, 38);
  tui.terminal.rows = 40;
  assert.equal(header.render(100).length, 21);
  tui.terminal.rows = 70;
  tui.terminal.columns = 36;
  assert.equal(header.render(36).length, 28);
  header.invalidate();

  let called = false;
  await start[0]({ type: "session_start" }, { mode: "print", ui: { setHeader: () => { called = true; } } });
  assert.equal(called, false);
});

test("settings keep the startup header but hide the loaded-resource listing so the logo has the room", () => {
  const s = JSON.parse(readFileSync(new URL("../pi-agent/settings.json", import.meta.url), "utf8"));
  assert.equal(s.quietStartup, "header");
});

test("settings skip Omarchy's backdrop, which would replace the logo with its own header", () => {
  // Omarchy links its Pi package into extensions/omarchy; Pi loads it after logo, so its header would win
  const s = JSON.parse(readFileSync(new URL("../pi-agent/settings.json", import.meta.url), "utf8"));
  assert.ok(s.extensions.includes("-extensions/omarchy/extensions/backdrop.ts"));
  assert.ok(!s.extensions.some((e: string) => /omarchy\/?$|omarchy\/extensions\/(web|footer)/.test(e)), "only the backdrop is left out");
});

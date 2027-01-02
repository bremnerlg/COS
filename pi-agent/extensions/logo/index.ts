/**
 * logo: replaces Pi's startup header (the Pi wordmark, version and key hints) with the COS mark
 * (docs/assets/cos-mark.png): a white tower under a mainframe, with red vessels branching through it and into roots,
 * drawn as UTF-8 half-block art (▀ ▄ █) in 24-bit colour: white #FFFFFF, red #FF2C2C, a darker red #961A1A for the
 * fine capillaries, and the terminal's own background for the mark's black.
 *
 * The four sizes in art.ts are built from the mark by lib/logo_art.py (run it after changing the mark). On each
 * render (and so on every resize) the largest one that fits the terminal is chosen: its height plus room for Pi's
 * editor, footer and startup notices, and its width plus a small indent. Small terminals get a five-row COS wordmark instead.
 * Nothing is drawn outside TUI mode (print, JSON and RPC mode have no header), nor with Options › Interface › COS logo
 * at startup off (Pi's own header is shown then).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { get } from "../options/settings.ts";
import { COMPACT, FULL, MEDIUM, MINI } from "./art.ts";

const WHITE = "\x1b[38;2;255;255;255m";
const RED = "\x1b[38;2;255;44;44m";
const CAPILLARY = "\x1b[38;2;150;26;26m";
const RESET = "\x1b[0m";
const FG_DEFAULT = "\x1b[39m";
const BG_DEFAULT = "\x1b[49m";
export const INDENT = "  ";
/** terminal rows kept free under the header for Pi's editor, footer and startup notices */
export const RESERVED_ROWS = 15;

/** foreground colour of each pixel character, and the same colour as a background (the lower pixel of a ▀ cell) */
const COLOR: Record<string, string> = { W: WHITE, R: RED, D: CAPILLARY };
const BG: Record<string, string> = Object.fromEntries(Object.entries(COLOR).map(([k, v]) => [k, v.replace("[38;", "[48;")]));

/** pixelsToAnsi: turn a pixel-art grid into one terminal line per two pixel rows with half blocks:
 *  '▀' top pixel only, '▄' bottom pixel only, '█' same colour in both, ' ' neither. The black background
 *  stays transparent (spaces with no colour), so the art sits on the terminal's own background. */
export function pixelsToAnsi(rows: string[]): string[] {
  const out: string[] = [];
  for (let y = 0; y + 1 < rows.length; y += 2) {
    let line = "";
    let fg: string | null = null;
    let bg: string | null = null;
    for (let x = 0; x < rows[y].length; x++) {
      const t = rows[y][x] ?? ".";
      const b = rows[y + 1]?.[x] ?? ".";
      let ch: string, wantFg: string | null, wantBg: string | null;
      if (t === "." && b === ".") { ch = " "; wantFg = null; wantBg = null; }
      else if (t === b) { ch = "█"; wantFg = COLOR[t]; wantBg = null; }
      else if (b === ".") { ch = "▀"; wantFg = COLOR[t]; wantBg = null; }
      else if (t === ".") { ch = "▄"; wantFg = COLOR[b]; wantBg = null; }
      else { ch = "▀"; wantFg = COLOR[t]; wantBg = BG[b]; }
      if (wantFg !== fg) { line += wantFg ?? FG_DEFAULT; fg = wantFg; }
      if (wantBg !== bg) { line += wantBg ?? BG_DEFAULT; bg = wantBg; }
      line += ch;
    }
    out.push(line + RESET);
  }
  return out;
}

export type LogoVariant = { name: string; cols: number; rows: number; lines: string[] };

/** the four sizes, largest first; cols and rows are the art's terminal size (pixels are half a cell high) */
export const VARIANTS: LogoVariant[] = [
  { name: "full", cols: FULL[0].length, rows: FULL.length / 2, lines: pixelsToAnsi(FULL) },
  { name: "medium", cols: MEDIUM[0].length, rows: MEDIUM.length / 2, lines: pixelsToAnsi(MEDIUM) },
  { name: "compact", cols: COMPACT[0].length, rows: COMPACT.length / 2, lines: pixelsToAnsi(COMPACT) },
  { name: "mini", cols: MINI[0].length, rows: MINI.length / 2, lines: pixelsToAnsi(MINI) },
];

/** pickVariant: the largest variant whose height leaves RESERVED_ROWS free and whose width fits (with indent and a spare column) */
export function pickVariant(termRows: number, termCols: number): LogoVariant | undefined {
  return VARIANTS.find((v) => termRows >= v.rows + RESERVED_ROWS && termCols >= INDENT.length + v.cols + 2);
}

/** the COS wordmark for terminals too small for the mini mark (5 rows, 23 columns) */
const WORDMARK = [
  " ████   ████   ████ ",
  "██    ██  ██  ██    ",
  "██    ██  ██   ████ ",
  "██    ██  ██      ██ ",
  " ████   ████   ████ ",
];

/** wordmarkLines: the COS wordmark in white; a plain "COS" if the terminal is narrower than the block letters */
export function wordmarkLines(termCols: number): string[] {
  if (termCols < INDENT.length + WORDMARK[0].length) return [INDENT + "\x1b[1m" + WHITE + "COS" + RESET];
  return WORDMARK.map((l) => INDENT + WHITE + l + RESET);
}

/** renderHeader: the logo lines for a terminal of termRows x termCols (rows may change between calls as the terminal resizes) */
export function renderHeader(termRows: number, termCols: number): string[] {
  const v = pickVariant(termRows, termCols);
  if (v) return v.lines.map((l) => INDENT + l);
  return wordmarkLines(termCols);
}

export default function logo(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui" || get("interface.header") === false) return;   // Options › Interface › COS logo at startup
    ctx.ui.setHeader((tui, _theme) => {
      const size = () => (tui as unknown as { terminal?: { rows?: number; columns?: number } }).terminal;
      return {
        render(width: number): string[] {
          const t = size();
          const rows = t?.rows ?? process.stdout.rows ?? 40;
          const cols = width || t?.columns || process.stdout.columns || 80;
          return renderHeader(rows, cols);
        },
        invalidate() {},
      };
    });
  });
}

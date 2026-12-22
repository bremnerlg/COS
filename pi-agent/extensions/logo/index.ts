/**
 * logo: replaces Pi's startup header (the Pi wordmark, version and key hints) with the COS mark: a white
 * terminal tower with a red branching tree and roots, drawn as UTF-8 half-block art (▀ ▄ █) in 24-bit colour.
 * The colours are the ones in docs/assets/cos-mark.png: white #FFFFFF, red #FF2C2C, black/transparent.
 *
 * Four hand-drawn sizes are embedded, the same design at decreasing detail. On each render (and so on every
 * resize) the largest one that fits the terminal is chosen: its height plus room for Pi's editor, footer and
 * startup notices, and its width plus a small indent. Small terminals get a five-row COS wordmark instead.
 * Nothing is drawn outside TUI mode (print, JSON and RPC mode have no header).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WHITE = "\x1b[38;2;255;255;255m";
const RED = "\x1b[38;2;255;44;44m";
const RESET = "\x1b[0m";
const FG_DEFAULT = "\x1b[39m";
const BG_DEFAULT = "\x1b[49m";
export const INDENT = "  ";
/** terminal rows kept free under the header for Pi's editor, footer and startup notices */
export const RESERVED_ROWS = 15;

/** Pixel art: each string is one pixel row, '.' transparent, 'W' white (#FFFFFF), 'R' red (#FF2C2C). */
const FULL: string[] = [
  "...........WWWWWWWWWWWWWWWWWW...........",
  "..........W..........R.R.R.R.W..........",
  "..........W...WWW............W..........",
  "..........W..W.W.W...R.R.R.R.W..........",
  "..........W.W..W..W..........W..........",
  "..........W.W.WWW.W..R.R.R.R.W..........",
  "..........W.W..W..W..........W..........",
  "..........W..W.W.W...WWWWWWW.W..........",
  "..........W...WWW............W..........",
  "..........W..........WWWWWWW.W..........",
  "..........W..................W..........",
  "...........WWWWWWWWRRWWWWWWWW...........",
  "..........WWWWWWWWWRRWWWWWWWWW..........",
  "..........W.WWWWWWWRRWWWWWWW.W..........",
  "..........W.W......RR......W.W..........",
  "..........W.W......RR......W.W..........",
  "..........W.W.R....RR......W.W..........",
  "..........W.WR.RR..RR......W.W..........",
  "..........W.WRR.RRRRR......W.W..........",
  "..........W.WRRR.RRRR......W.W..........",
  "..........W.W.RRR.RRR......W.W..........",
  "..........W.W.RRRRRRRR.....W.W..........",
  "..........W.W..R...RR...R..W.W..........",
  "..........W.W...R..RRRRRRR.W.W..........",
  "..........W.W...RR.RRRRR.RRW.W..........",
  "..........W.W.....RRRR..RRRW.W..........",
  "..........W.W......RRRR.RR.W.W..........",
  "..........W.W.....RRRRR.R..W.W..........",
  "..........W.W......RR.R.R..W.W..........",
  "..........W.W......RR.RR.R.W.W..........",
  "..........W.W......RR..RR.RW.W..........",
  "..........W.W......RRRRR..RW.W..........",
  "..........W.W.....RRRRRR.RRW.W..........",
  "..........W.W.....RRR...R..W.W..........",
  "..........W.W......RR.RR...W.W..........",
  "..........W.W......RRR.....W.W..........",
  "..........W.W......RR......W.W..........",
  "..........W.W..R...RR......W.W..........",
  "..........W.W.RRRRRRR......W.W..........",
  "..........W.WR.RRRRRRR.....W.W..........",
  "..........W.WRRRRR.RRR.....W.W..........",
  "..........W.WR.RRR.RR......W.W..........",
  "..........W.W.RR.RRRR......W.W..........",
  "..........W.W.RRR.RRR......W.W..........",
  "..........W.W....R.RR......W.W..........",
  "..........W.W.....RRR......W.W..........",
  "..........W.W......RRR.RR..W.W..........",
  "..........W.W......RRRR.RR.W.W..........",
  "..........W.W.....RRRRR.R.RW.W..........",
  "..........W.W...RR.RR.R...RW.W..........",
  "..........W.W.RRRR.RR..R.R.W.W..........",
  "..........W.WR.RRR.RR..RRR.W.W..........",
  "..........W.WRRRR.RRRRR.R..W.W..........",
  "..........W.WRR...RRRR.R.RRW.W..........",
  "..........W.W.RRRRRRR..R.RRW.W..........",
  "..........W.W.R.RRRRR.R..R.W.W..........",
  "..........W.W....RRRR...R..W.W..........",
  "..........W.W....RRRR.RR...W.W..........",
  "..........W.W......RR......W.W..........",
  "..........W.WWWWWWWRRWWWWWWW.W..........",
  "..........W......W.RR...W....W..........",
  "..........W......W.RR...W....W..........",
  "WWWWWWWWWWWWWWWWWWWRRWWWWWWWWWWWWWWWWWWW",
  "...................RR...................",
  "..................RRRR..................",
  "................RR.RR.RR................",
  "...............RR..RR..RR...............",
  "..............RR..RRRR..RR..............",
  ".............RR..R.RR.R..RR.............",
  "............RRR.R..RR..R.RRR............",
  "...........RR..R..RRRR..RR.RR...........",
  "..........RR..R..RRRR.R..RR.RR..........",
  "........RRRR.R..R..RRR.R..R.RRRR........",
  ".......RRR..R.RR...RR...RR.R.RRRR.......",
  "......RRR..RR.RR...RR...RRRRRR.R.R......",
  ".......R..RR.RR....RR....RR.RR..R.......",
];
// FULL: 40 x 76 pixels

const MEDIUM: string[] = [
  "........WWWWWWWWWWWWWW........",
  ".......W......R.R.R.R.W.......",
  ".......W.WWW..........W.......",
  ".......WW.W.W.R.R.R.R.W.......",
  ".......WWWWWW.........W.......",
  ".......WW.W.W.R.R.R.R.W.......",
  ".......W.WWW..........W.......",
  ".......W......WWWWWWW.W.......",
  ".......W......WWWWWWW.W.......",
  "........WWWWWW..WWWWWW........",
  ".......WWWWWWWRRWWWWWWW.......",
  ".......W.WWWWWRRWWWWW.W.......",
  ".......W.W....RR....W.W.......",
  ".......W.W....RR....W.W.......",
  ".......W.W.RR.RR....W.W.......",
  ".......W.WRRRRRR....W.W.......",
  ".......W.WRR.RRR....W.W.......",
  ".......W.WR..RRR....W.W.......",
  ".......W.W.RRRRR.RR.W.W.......",
  ".......W.W..R.RRR..RW.W.......",
  ".......W.W...RRRR.RRW.W.......",
  ".......W.W..R.RRR.R.W.W.......",
  ".......W.W....RR.RR.W.W.......",
  ".......W.W....RRRR..W.W.......",
  ".......W.W....RR.RR.W.W.......",
  ".......W.W....RRRRRRW.W.......",
  ".......W.W.R..RR..R.W.W.......",
  ".......W.WRRRRRR.RR.W.W.......",
  ".......W.WR.R.RRR..RW.W.......",
  ".......W.WR.RRRR....W.W.......",
  ".......W.W.RRRRR....W.W.......",
  ".......W.W..RRRR.R..W.W.......",
  ".......W.W..RRRRR.R.W.W.......",
  ".......W.W.R..RRR..RW.W.......",
  ".......W.W....RRR.RRW.W.......",
  ".......W.W....RR.RRRW.W.......",
  ".......W.W....RR.RR.W.W.......",
  ".......W.W...RRRRRR.W.W.......",
  ".......W.W.RR.RR.RR.W.W.......",
  ".......W.WRRR.RR.R.RW.W.......",
  ".......W.WRR.RRRR.R.W.W.......",
  ".......W.W.RR.RRRR..W.W.......",
  ".......W.W..RRRRR...W.W.......",
  ".......W.W...RRR....W.W.......",
  ".......W.W....RR....W.W.......",
  ".......W.WWWWWRRWWWWW.W.......",
  ".......W....W.RR.W....W.......",
  "WWWWWWWWWWWWWWRRWWWWWWWWWWWWWW",
  "............RRRRRR............",
  "...........R..RR..R...........",
  ".........RRR..RR..RRR.........",
  "........R.R..RRRR..R.R........",
  ".......RRR..R.RR.R..RRR.......",
  ".......R...RRRRRRRR...R.......",
  "......R.RRRRR.RR.RRRRR.R......",
  ".......RR..R..RR..R..RR.......",
];
// MEDIUM: 30 x 56 pixels

const COMPACT: string[] = [
  "....WWWWWWWWWWWWWW....",
  "...W......R.R.R.R.W...",
  "...W.WWW..........W...",
  "...WW.W.W.R.R.R.R.W...",
  "...WWWWWW.........W...",
  "...WW.W.W.R.R.R.R.W...",
  "...W.WWW..........W...",
  "...W......WWWWWWW.W...",
  "....WWWWWW..WWWWWW....",
  "..WWWWWWWWRRWWWWWWWW..",
  "..W.WWWWWWRRWWWWWW.W..",
  "..W.W.....RR.....W.W..",
  "..W.W.RRR.RR.....W.W..",
  "..W.W.R.RRRR.....W.W..",
  "..W.WR.R..RR.....W.W..",
  "..W.WR.R.RRR.RR..W.W..",
  "..W.W.RRR.RRRR.R.W.W..",
  "..W.W.RRR.RR.R..RW.W..",
  "..W.W.R.RRRRR.R.RW.W..",
  "..W.W.....RR.RRR.W.W..",
  "..W.W...RRRR..RR.W.W..",
  "..W.W..RRRRR.RR..W.W..",
  "..W.W.R.R.RRR...RW.W..",
  "..W.WRR..RRR..R..W.W..",
  "..W.WR.R.RRR.R...W.W..",
  "..W.W.R..RRRRRR..W.W..",
  "..W.W.RR..RR.R.R.W.W..",
  "..W.W...RRRRR.R.RW.W..",
  "..W.W.....RR.RR.RW.W..",
  "..W.W.....RRR..R.W.W..",
  "..W.W.....RR..RR.W.W..",
  "..W.W.....RRRR...W.W..",
  "..W.W.....RR.....W.W..",
  "..W.WWWWWWRRWWWWWW.W..",
  "WWWWWWWWWWRRWWWWWWWWWW",
  ".........RRRR.........",
  "........R.RR.R........",
  "......RR..RR..RR......",
  ".....RR..RRRR..RR.....",
  "....RR..R.RR.R..RR....",
  "...RR..RRRRRRRR..RR...",
  "..R...RRR.RR.RRR...R..",
];
// COMPACT: 22 x 42 pixels

const MINI: string[] = [
  "...WWWWWWWWWWWW...",
  "..W....R.R.R.R.W..",
  "..W.W..........W..",
  "..WWWW.R.R.R.R.W..",
  "..W.W..........W..",
  "..W....WWWWWWW.W..",
  "..W............W..",
  "...WWWWW..WWWWW...",
  ".WWWWWWWRRWWWWWWW.",
  ".W.WWWWWRRWWWWW.W.",
  ".W.W.RR.RR....W.W.",
  ".W.W.RRRRR....W.W.",
  ".W.WR.R.RR....W.W.",
  ".W.WRR.RRR.R..W.W.",
  ".W.W.R..RRR.R.W.W.",
  ".W.W.RR.RRR.RRW.W.",
  ".W.W...RRR..RRW.W.",
  ".W.W...RRR.RR.W.W.",
  ".W.W.RR.RRRRR.W.W.",
  ".W.W.RR.RRR.R.W.W.",
  ".W.WR.R.RRR...W.W.",
  ".W.WR..RRR.RR.W.W.",
  ".W.W.RR.RRRRRRW.W.",
  ".W.W..R.RR.RRRW.W.",
  ".W.W..RRRR..R.W.W.",
  ".W.W...RRRRR..W.W.",
  ".W.WWWWWRRWWWWW.W.",
  "WWWWWWWWRRWWWWWWWW",
  ".......RRRR.......",
  "......R.RR.R......",
  ".....R..RR..R.....",
  "...RRR.RRRR.RRR...",
  "..RRR.R.RR.R.RRR..",
  ".....R.RRRR.R.....",
];
// MINI: 18 x 34 pixels

const COLOR: Record<string, string> = { W: WHITE, R: RED };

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
      else { ch = "▀"; wantFg = COLOR[t]; wantBg = COLOR[b]; }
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
    if (ctx.mode !== "tui") return;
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

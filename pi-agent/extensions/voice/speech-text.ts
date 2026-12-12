/**
 * speech-text: turns streamed Markdown replies into sentences worth saying aloud.
 * No Pi imports, so tests/speech_text.test.ts runs it directly under node --test.
 *  - SentenceChunker: feed text deltas, get whole sentences back as soon as they end; code blocks and tables
 *    become one short description each ("Code block, 12 lines of C."); brief mode stops after the first paragraph.
 *  - speakable: one line of Markdown to plain words (units, symbols and hex read out).
 *  - spokenCommand: "... send it", "... stop listening" at the end of a dictated transcript; "scratch that" alone.
 *  - addressed: whether a heard phrase calls the assistant by its name (the wake word), and the request in it.
 * Reasoning normally arrives as separate thinking deltas and is never passed in here. A model whose chat template
 * leaves <think>...</think> in the answer text is handled too: the chunker drops everything inside the tags, and a
 * lone </think> discards whatever it had not yet spoken.
 */

const UNITS: [string, string][] = [
  ["kΩ", "kilohms"], ["MΩ", "megohms"], ["Ω", "ohms"], ["kohm", "kilohms"], ["ohm", "ohms"],
  ["µF", "microfarads"], ["uF", "microfarads"], ["nF", "nanofarads"], ["pF", "picofarads"], ["mF", "millifarads"],
  ["µH", "microhenries"], ["uH", "microhenries"], ["mH", "millihenries"], ["nH", "nanohenries"],
  ["mV", "millivolts"], ["µV", "microvolts"], ["kV", "kilovolts"], ["V", "volts"],
  ["mA", "milliamps"], ["µA", "microamps"], ["uA", "microamps"], ["nA", "nanoamps"], ["A", "amps"],
  ["mW", "milliwatts"], ["kW", "kilowatts"], ["W", "watts"],
  ["GHz", "gigahertz"], ["MHz", "megahertz"], ["kHz", "kilohertz"], ["Hz", "hertz"],
  ["ns", "nanoseconds"], ["µs", "microseconds"], ["us", "microseconds"], ["ms", "milliseconds"],
  ["KiB", "kibibytes"], ["MiB", "mebibytes"], ["GiB", "gibibytes"], ["KB", "kilobytes"], ["kB", "kilobytes"],
  ["MB", "megabytes"], ["GB", "gigabytes"], ["dB", "decibels"], ["°C", "degrees C"], ["°F", "degrees F"],
];
const SYMBOLS: [RegExp, string][] = [
  [/≈/g, " about "], [/±/g, " plus or minus "], [/→|->|=>/g, " to "], [/≤|<=/g, " at most "], [/≥|>=/g, " at least "],
  [/≠|!=/g, " not equal to "], [/×/g, " times "], [/÷/g, " divided by "], [/√/g, " square root of "],
  [/π/g, " pi "], [/°/g, " degrees "], [/µ/g, " micro "], [/&/g, " and "], [/%/g, " percent"],
];
const ABBREV = /\b(e\.g|i\.e|etc|vs|approx|Mr|Mrs|Dr|Fig|No)\.$/i;
const unitPattern = new RegExp(
  `(\\d)\\s?(${UNITS.map(([u]) => u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\d])`, "gu");
const unitWord = new Map(UNITS);

/** Hex like 0x3FF4 read as "hex 3 F F 4" (long values are not spelled out). */
function readHex(s: string): string {
  return s.replace(/\b0x([0-9a-fA-F]+)\b/g, (_m, h: string) =>
    h.length > 8 ? "a long hex number" : `hex ${h.toUpperCase().split("").join(" ")}`);
}

/** One line of Markdown to plain spoken words. An all-capitals NAME (the assistant's, e.g. "AM") is read as a word,
 * not spelled out or taken for a time of day. */
export function speakable(line: string, name = ""): string {
  let s = line;
  if (name && /^[\p{Lu}\d]{2,6}$/u.test(name)) s = s.replace(new RegExp(`\\b${name}\\b`, "g"), name.toLowerCase());
  s = s.replace(/<[^>]+>/g, " ");                                  // HTML tags
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");                  // images
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");                   // links -> their text
  s = s.replace(/https?:\/\/\S+/g, " a link ");                    // bare URLs
  s = s.replace(/^\s{0,3}#{1,6}\s+/, "");                          // headings
  s = s.replace(/^\s*>\s?/, "");                                   // block quotes
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");                   // list markers
  s = s.replace(/^\s*[-*_]{3,}\s*$/, "");                          // horizontal rules
  s = s.replace(/`([^`]*)`/g, "$1");                               // inline code: read plainly
  s = s.replace(/(\*\*|__|\*|_|~~)(?=\S)([^]*?\S)\1/g, "$2");       // bold, italic, strike
  s = readHex(s);
  s = s.replace(unitPattern, (_m, d: string, u: string) => `${d} ${unitWord.get(u) ?? u}`);
  for (const [re, w] of SYMBOLS) s = s.replace(re, w);
  s = s.replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, "");      // emoji
  s = s.replace(/[*_#|`~<>{}\[\]\\]/g, " ");                        // leftover markup
  return s.replace(/\s+/g, " ").trim();
}

export type ChunkerOptions = { brief?: boolean; name?: string };

/** Streamed Markdown -> spoken sentences. push() returns sentences that are complete; flush() the rest.
 * Brief mode speaks the first paragraph (headings before it included) and then only counts what follows. */
export class SentenceChunker {
  private buf = "";
  private fence: { lang: string; lines: number } | null = null;
  private tableRows = 0;
  private readonly brief: boolean;
  private spokeInPara = false;     // a non-heading sentence of this paragraph was spoken
  private firstDone = false;       // the first paragraph is over
  private countedPara = false;     // this paragraph is already counted as skipped
  private skipped = 0;
  private thinking = false;        // inside <think>...</think> in the answer text
  private tagTail = "";            // a possible tag split across deltas, e.g. "</thi"

  private readonly name: string;

  constructor(opts: ChunkerOptions = {}) { this.brief = !!opts.brief; this.name = opts.name ?? ""; }

  push(delta: string): string[] {
    const kept = this.dropThinking(delta);   // may clear this.buf (a lone </think>), so read buf after it
    this.buf += kept;
    const out: string[] = [];
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line, out);
    }
    // inside a line: speak finished sentences early, unless the line may still become a heading, code or a table
    if (!this.fence && !/^\s*(`|~|\||#)/.test(this.buf)) {
      const { done, rest } = splitSentences(this.buf);
      if (done.length) { this.buf = rest; for (const s of done) this.say(s, out); }
    }
    return out;
  }

  flush(): string[] {
    const out: string[] = [];
    if (this.tagTail && !this.thinking) this.buf += this.tagTail;
    this.tagTail = ""; this.thinking = false;
    if (this.buf) { const l = this.buf; this.buf = ""; this.line(l, out); }
    if (this.fence) { this.block(describeCode(this.fence.lang, this.fence.lines), out); this.fence = null; }
    this.endTable(out);
    this.endParagraph();
    if (this.brief && this.skipped > 0) {
      const n = this.skipped;
      out.push(`Plus ${n} more ${n === 1 ? "part" : "parts"}; see the screen.`);
    }
    this.skipped = 0; this.firstDone = false;
    return out;
  }

  /** remove <think>...</think> from answer text; a stray </think> means the unspoken text so far was reasoning */
  private dropThinking(delta: string): string {
    let s = this.tagTail + delta, kept = "";
    this.tagTail = "";
    for (;;) {
      if (this.thinking) {
        const close = s.indexOf("</think>");
        if (close < 0) { this.tagTail = partialTag(s); return kept; }
        s = s.slice(close + 8); this.thinking = false;
        continue;
      }
      const open = s.indexOf("<think>"), close = s.indexOf("</think>");
      if (close >= 0 && (open < 0 || close < open)) { kept = ""; this.buf = ""; s = s.slice(close + 8); continue; }
      if (open < 0) { this.tagTail = partialTag(s); return kept + s.slice(0, s.length - this.tagTail.length); }
      kept += s.slice(0, open); s = s.slice(open + 7); this.thinking = true;
    }
  }

  private line(raw: string, out: string[]): void {
    const fenceMark = raw.match(/^\s*(```|~~~)\s*([\w+#.-]*)/);
    if (this.fence) {
      if (fenceMark) { this.block(describeCode(this.fence.lang, this.fence.lines), out); this.fence = null; }
      else this.fence.lines++;
      return;
    }
    if (fenceMark) { this.endTable(out); this.endParagraph(); this.fence = { lang: fenceMark[2] ?? "", lines: 0 }; return; }
    if (/^\s*\|/.test(raw)) {
      if (!/^\s*\|?[\s:|-]+\|?\s*$/.test(raw)) this.tableRows++;   // separator rows don't count
      return;
    }
    this.endTable(out);
    if (!raw.trim()) { this.endParagraph(); return; }
    if (/^\s{0,3}#{1,6}\s/.test(raw)) { this.endParagraph(); this.say(raw, out, true); return; }
    const { done, rest } = splitSentences(raw);
    for (const s of done) this.say(s, out);
    if (rest.trim()) this.say(rest, out);
  }

  private endTable(out: string[]): void {
    if (this.tableRows > 0) {
      const rows = this.tableRows - 1;                              // minus the header row
      this.block(`Table with ${rows} ${rows === 1 ? "row" : "rows"}.`, out);
      this.tableRows = 0;
    }
  }

  /** code blocks and tables are a paragraph of their own */
  private block(text: string, out: string[]): void { this.endParagraph(); this.say(text, out); this.endParagraph(); }

  private endParagraph(): void {
    if (this.spokeInPara) this.firstDone = true;
    this.spokeInPara = false; this.countedPara = false;
  }

  private say(text: string, out: string[], heading = false): void {
    const s = speakable(text, this.name);
    if (!/[\p{L}\d]/u.test(s)) return;
    if (this.brief && this.firstDone) {                             // brief: count what is left, say none of it
      if (!heading && !this.countedPara) { this.skipped++; this.countedPara = true; }
      return;
    }
    if (!heading) this.spokeInPara = true;
    out.push(s);
  }
}

/** the longest end of s that could be the start of a <think> or </think> tag */
function partialTag(s: string): string {
  for (let n = Math.min(s.length, 8); n > 0; n--) {
    const tail = s.slice(-n);
    if ("<think>".startsWith(tail) || "</think>".startsWith(tail)) return tail;
  }
  return "";
}

/** Split off sentences that end with . ! ? (or : before a list) followed by a space; keep the unfinished rest. */
export function splitSentences(text: string): { done: string[]; rest: string } {
  const done: string[] = [];
  let start = 0;
  const re = /[.!?]+["')\]]*\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    const candidate = text.slice(start, end).trim();
    if (ABBREV.test(candidate)) continue;                          // "e.g. " is not the end of a sentence
    if (/^(?:[-*+]\s*)?(?:\d+|[a-zA-Z]|[ivx]+)[.)]$/.test(candidate)) continue; // "1. ", "b) ": a list number
    if (/\b[A-Z]\.$/.test(candidate) && candidate.length > 2) continue; // initials, "U.S."
    done.push(candidate);
    start = end;
  }
  return { done, rest: text.slice(start) };
}

const LANG_NAMES: Record<string, string> = {
  c: "C", h: "C", cpp: "C plus plus", "c++": "C plus plus", py: "Python", python: "Python", sh: "shell",
  bash: "shell", shell: "shell", console: "shell", asm: "assembly", s: "assembly", nasm: "assembly", x86asm: "assembly",
  riscv: "RISC-V assembly", js: "JavaScript", ts: "TypeScript", json: "JSON", spice: "SPICE", cir: "SPICE",
  make: "Makefile", makefile: "Makefile", cmake: "CMake", rust: "Rust", go: "Go", text: "text", md: "Markdown",
};

export function describeCode(lang: string, lines: number): string {
  const name = LANG_NAMES[lang.toLowerCase()] ?? (lang ? lang : "");
  const n = `${lines} ${lines === 1 ? "line" : "lines"}`;
  return name ? `Code block, ${n} of ${name}.` : `Code block, ${n}.`;
}

export type SpokenCommand = { text: string; action: "send" | "clear" | "stop" | null };

/** Voice commands said at the end of (or instead of) a dictated prompt. */
export function spokenCommand(transcript: string): SpokenCommand {
  const t = transcript.trim();
  const bare = t.replace(/[.!?,\s]+$/, "").toLowerCase();
  if (/^(scratch that|clear that|delete that)$/.test(bare)) return { text: "", action: "clear" };
  if (bare === "goodbye") return { text: "", action: "stop" };
  const stop = t.match(/^(.*?)[,.\s]*\b(stop listening|stop conversation)[.!\s]*$/i);
  if (stop) return { text: stop[1].trim(), action: "stop" };
  const send = t.match(/^(.*?)[,.\s]*\b(send it|send that|send)[.!\s]*$/i);
  if (send) return { text: send[1].trim(), action: "send" };
  return { text: t, action: null };
}

const FILLER = new Set(["hey", "hi", "hello", "ok", "okay", "oh", "so", "um", "uh", "er", "well", "right", "excuse", "me", "dear"]);
const fold = (w: string) => w.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

/** Is a heard phrase addressed to NAME? The name must open it (after words like "hey" or "okay") or close it, as one
 * word or split in two ("Sky net"); a name in the middle of a sentence is only a mention. Returns the request without
 * the name ("" when the name was said alone), or null when the phrase is not addressed to NAME. */
export function addressed(transcript: string, name: string): string | null {
  const want = fold(name);
  if (!want) return null;
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  const keys = words.map(fold);
  const at = (i: number, n: number) => keys.slice(i, i + n).join("") === want;
  const tidy = (ws: string[]) => ws.join(" ").replace(/^[\s,.;:!?-]+/, "").replace(/[\s,;:-]+$/, "").trim();
  let i = 0;
  while (i < keys.length && FILLER.has(keys[i]) && !at(i, 1)) i++;
  for (const n of [1, 2]) if (i < keys.length && at(i, n)) return tidy(words.slice(i + n));
  for (const n of [1, 2]) {
    const j = keys.length - n;
    if (j > 0 && at(j, n)) return tidy(words.slice(0, j)).replace(/[,;:]$/, "") + (/[?!.]$/.test(words.at(-1)!) ? words.at(-1)!.slice(-1) : "");
  }
  return null;
}

/** the visible text of a message: its text parts (a plain string as it is); thinking and tool calls are left out */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => !!c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text).join("\n");
}

/** the last `max` characters of the conversation: dictation uses its words to pick the terms whisper is primed with */
export class ConversationContext {
  private text = "";
  private readonly max: number;
  constructor(max = 4000) { this.max = max; }
  add(s: string): void { if (s.trim()) this.text = (this.text ? this.text + "\n" + s : s).slice(-this.max); }
  /** the conversation plus EXTRA (the prompt box), trimmed to the same length */
  with(extra = ""): string { return (extra.trim() ? this.text + "\n" + extra : this.text).slice(-this.max); }
}

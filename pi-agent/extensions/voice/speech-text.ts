/**
 * speech-text: turns streamed Markdown replies into sentences worth saying aloud.
 * No Pi imports, so tests/speech_text.test.ts runs it directly under node --test.
 *  - SentenceChunker: feed text deltas, get whole sentences back as soon as they end; code blocks and tables
 *    become one short description each ("Code block, 12 lines of C."); brief mode stops after the first paragraph.
 *  - speakable: one line of Markdown to plain words (units, symbols and hex read out).
 *  - spokenCommand: "... send it", "... stop listening", "... scratch that" at the end of a dictated transcript; "scratch that" alone.
 *  - addressed: whether a heard phrase calls the assistant by its name or another form of it (the wake word), and
 *    the request in it. Names are compared by how they sound, so whisper's spellings of them still match.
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
const REGEX_SPECIAL_CHARACTER = /[.*+?^${}()|[\]\\]/g;
const escapeForRegex = (text: string) => text.replace(REGEX_SPECIAL_CHARACTER, "\\$&");

const NUMBER_WITH_UNIT = new RegExp(
  `(\\d)\\s?(${UNITS.map(([unit]) => escapeForRegex(unit)).join("|")})(?![\\p{L}\\d])`, "gu");
const unitWord = new Map(UNITS);
const HEX_NUMBER = /\b0x([0-9a-fA-F]+)\b/g;
const LONGEST_SPELLED_HEX = 8;

// Markdown and other markup, in the order speakable removes it
const ALL_CAPITALS_NAME = /^[\p{Lu}\d]{2,6}$/u;
const HAS_DIGIT = /\d/;
const HTML_TAG = /<[^>]+>/g;
const IMAGE = /!\[([^\]]*)\]\([^)]*\)/g;
const LINK = /\[([^\]]+)\]\([^)]*\)/g;
const BARE_URL = /https?:\/\/\S+/g;
const HEADING_MARK = /^\s{0,3}#{1,6}\s+/;
const BLOCK_QUOTE_MARK = /^\s*>\s?/;
const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HORIZONTAL_RULE = /^\s*[-*_]{3,}\s*$/;
const INLINE_CODE = /`([^`]*)`/g;
const EMPHASIS = /(\*\*|__|\*|_|~~)(?=\S)([^]*?\S)\1/g;
const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}]/gu;
const LEFTOVER_MARKUP = /[*_#|`~<>{}\[\]\\]/g;
const WHITESPACE_RUN = /\s+/g;

// how a line of a streamed reply starts
const MAY_BECOME_BLOCK = /^\s*(`|~|\||#)/;
const CODE_FENCE = /^\s*(```|~~~)\s*([\w+#.-]*)/;
const TABLE_ROW = /^\s*\|/;
const TABLE_SEPARATOR_ROW = /^\s*\|?[\s:|-]+\|?\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const HAS_WORD = /[\p{L}\d]/u;

// where a sentence ends, and the periods that do not end one
const SENTENCE_END = /[.!?]+["')\]]*\s+/g;
const ABBREVIATION = /\b(e\.g|i\.e|etc|vs|approx|Mr|Mrs|Dr|Fig|No)\.$/i;
const LIST_NUMBER = /^(?:[-*+]\s*)?(?:\d+|[a-zA-Z]|[ivx]+)[.)]$/;
const INITIAL = /\b[A-Z]\.$/;

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/** how an all-capitals name is read: as a word, or letter by letter when it has digits (a zero as "oh") */
const nameAsSaid = (name: string) => HAS_DIGIT.test(name)
  ? [...name].map((c) => (HAS_DIGIT.test(c) ? DIGIT_SOUNDS[Number(c)] : c)).join(" ")
  : name.toLowerCase();

/** Hex like 0x3FF4 read as "hex 3 F F 4" (long values are not spelled out). */
function readHex(s: string): string {
  return s.replace(HEX_NUMBER, (_m, h: string) =>
    h.length > LONGEST_SPELLED_HEX ? "a long hex number" : `hex ${h.toUpperCase().split("").join(" ")}`);
}

/** One line of Markdown to plain spoken words. An all-capitals NAME (the assistant's) is read as a word ("COS"),
 * not spelled out or taken for a time of day; one with digits is read letter by letter ("C3P0": C three P oh). */
export function speakable(line: string, name = ""): string {
  let s = line;
  if (name && ALL_CAPITALS_NAME.test(name)) s = s.replace(new RegExp(`\\b${escapeForRegex(name)}\\b`, "g"), nameAsSaid(name));
  s = s.replace(HTML_TAG, " ");
  s = s.replace(IMAGE, "$1");
  s = s.replace(LINK, "$1");
  s = s.replace(BARE_URL, " a link ");
  s = s.replace(HEADING_MARK, "");
  s = s.replace(BLOCK_QUOTE_MARK, "");
  s = s.replace(LIST_MARK, "");
  s = s.replace(HORIZONTAL_RULE, "");
  s = s.replace(INLINE_CODE, "$1");
  s = s.replace(EMPHASIS, "$2");
  s = readHex(s);
  s = s.replace(NUMBER_WITH_UNIT, (_m, digit: string, unit: string) => `${digit} ${unitWord.get(unit) ?? unit}`);
  for (const [symbol, words] of SYMBOLS) s = s.replace(symbol, words);
  s = s.replace(EMOJI, "");
  s = s.replace(LEFTOVER_MARKUP, " ");
  return s.replace(WHITESPACE_RUN, " ").trim();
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
  private searchFrom = 0;          // where scanning this.buf for the next sentence end can resume

  private readonly name: string;

  constructor(opts: ChunkerOptions = {}) { this.brief = !!opts.brief; this.name = opts.name ?? ""; }

  push(delta: string): string[] {
    const before = this.buf;
    const kept = this.dropThinking(delta);   // may clear this.buf (a lone </think>), so read buf after it
    if (this.buf !== before) this.searchFrom = 0;
    this.buf += kept;
    const out: string[] = [];
    let nl: number, hadLine = false;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line, out);
      hadLine = true;
    }
    if (hadLine) this.searchFrom = 0;
    // inside a line: speak finished sentences early, unless the line may still become a heading, code or a table
    if (!this.fence && !MAY_BECOME_BLOCK.test(this.buf)) {
      const { done, rest } = this.splitIncremental();
      if (done.length) { this.buf = rest; this.searchFrom = 0; for (const s of done) this.say(s, out); }
    }
    return out;
  }

  /** Split finished sentences from the buffered line, scanning only newly appended text since the last push. */
  private splitIncremental(): { done: string[]; rest: string } {
    const text = this.buf, done: string[] = [];
    let start = 0;
    SENTENCE_END.lastIndex = this.searchFrom;
    let m: RegExpExecArray | null;
    while ((m = SENTENCE_END.exec(text))) {
      const end = m.index + m[0].length;
      const candidate = text.slice(start, end).trim();
      if (ABBREVIATION.test(candidate) || LIST_NUMBER.test(candidate) || (INITIAL.test(candidate) && candidate.length > 2)) {
        SENTENCE_END.lastIndex = m.index + 1;
        continue;
      }
      done.push(candidate);
      start = SENTENCE_END.lastIndex = end;
    }
    this.searchFrom = done.length ? 0 : trailingSentenceStart(text);
    return { done, rest: text.slice(start) };
  }

  flush(): string[] {
    const out: string[] = [];
    if (this.tagTail && !this.thinking) this.buf += this.tagTail;
    this.tagTail = ""; this.thinking = false; this.searchFrom = 0;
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
        const close = s.indexOf(THINK_CLOSE);
        if (close < 0) { this.tagTail = partialTag(s); return kept; }
        s = s.slice(close + THINK_CLOSE.length); this.thinking = false;
        continue;
      }
      const open = s.indexOf(THINK_OPEN), close = s.indexOf(THINK_CLOSE);
      if (close >= 0 && (open < 0 || close < open)) { kept = ""; this.buf = ""; s = s.slice(close + THINK_CLOSE.length); continue; }
      if (open < 0) { this.tagTail = partialTag(s); return kept + s.slice(0, s.length - this.tagTail.length); }
      kept += s.slice(0, open); s = s.slice(open + THINK_OPEN.length); this.thinking = true;
    }
  }

  private line(raw: string, out: string[]): void {
    const fenceMark = raw.match(CODE_FENCE);
    if (this.fence) {
      if (fenceMark) { this.block(describeCode(this.fence.lang, this.fence.lines), out); this.fence = null; }
      else this.fence.lines++;
      return;
    }
    if (fenceMark) { this.endTable(out); this.endParagraph(); this.fence = { lang: fenceMark[2] ?? "", lines: 0 }; return; }
    if (TABLE_ROW.test(raw)) {
      if (!TABLE_SEPARATOR_ROW.test(raw)) this.tableRows++;
      return;
    }
    this.endTable(out);
    if (!raw.trim()) { this.endParagraph(); return; }
    if (HEADING.test(raw)) { this.endParagraph(); this.say(raw, out, true); return; }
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
    if (!HAS_WORD.test(s)) return;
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
  for (let n = Math.min(s.length, THINK_CLOSE.length); n > 0; n--) {
    const tail = s.slice(-n);
    if (THINK_OPEN.startsWith(tail) || THINK_CLOSE.startsWith(tail)) return tail;
  }
  return "";
}

/** Start of a trailing punctuation/closing-quote run that could still become a sentence end when more text arrives. */
function trailingSentenceStart(s: string): number {
  let i = s.length;
  while (i > 0 && /["')\]]/.test(s[i - 1])) i--;
  if (i > 0 && /[.!?]/.test(s[i - 1])) {
    while (i > 0 && /[.!?]/.test(s[i - 1])) i--;
    return i;
  }
  return s.length;
}

/** Split off sentences that end with . ! ? (or : before a list) followed by a space; keep the unfinished rest. */
export function splitSentences(text: string): { done: string[]; rest: string } {
  const done: string[] = [];
  let start = 0;
  SENTENCE_END.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENTENCE_END.exec(text))) {
    const end = m.index + m[0].length;
    const candidate = text.slice(start, end).trim();
    if (ABBREVIATION.test(candidate) || LIST_NUMBER.test(candidate)) { SENTENCE_END.lastIndex = m.index + 1; continue; }
    if (INITIAL.test(candidate) && candidate.length > 2) { SENTENCE_END.lastIndex = m.index + 1; continue; }
    done.push(candidate);
    start = SENTENCE_END.lastIndex = end;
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

const SCRATCH_PHRASES = ["scratch that", "clear that", "delete that"];   // alone: take the last dictation back
const UNDO_PHRASE = "scratch that";        // after other words: drop this dictation ("delete that" is a request then)
const STOP_PHRASES = ["stop listening", "stop conversation", "goodbye"];
const SEND_PHRASES = ["send it", "send that"];
const anyOf = (phrases: string[]) => `(${phrases.join("|")})`;
/** the words before PHRASES at the end of a transcript, with the commas and full stops between them dropped */
const endingWith = (phrases: string[]) => new RegExp(`^(.*?)[,.\\s]*\\b${anyOf(phrases)}[.!\\s]*$`, "i");

const TRAILING_PUNCTUATION = /[.!?,\s]+$/;
const SCRATCH_ALONE = new RegExp(`^${anyOf(SCRATCH_PHRASES)}$`);
const ENDS_WITH_SCRATCH = new RegExp(`\\b${UNDO_PHRASE}$`);
const ENDS_WITH_STOP = endingWith(STOP_PHRASES);
const ENDS_WITH_SEND = endingWith(SEND_PHRASES);

export type SpokenCommand = { text: string; action: "send" | "clear" | "drop" | "stop" | null };

/** Voice commands said at the end of (or instead of) a dictated prompt: the phrases that end a recording in cos-voice
 * (ends_with_stop). "scratch that", "clear that" or "delete that" alone takes the last dictation back ("clear").
 * After other words only "scratch that" is a command, dropping this dictation ("drop"): "the file in /tmp, delete
 * that" is a request. */
export function spokenCommand(transcript: string): SpokenCommand {
  const t = transcript.trim();
  const bare = t.replace(TRAILING_PUNCTUATION, "").toLowerCase();
  if (SCRATCH_ALONE.test(bare)) return { text: "", action: "clear" };
  if (ENDS_WITH_SCRATCH.test(bare)) return { text: "", action: "drop" };
  const stop = t.match(ENDS_WITH_STOP);
  if (stop) return { text: stop[1].trim(), action: "stop" };
  const send = t.match(ENDS_WITH_SEND);
  if (send) return { text: send[1].trim(), action: "send" };
  return { text: t, action: null };
}

// ---------- hearing the assistant's name ----------
// Whisper writes a name the way it guesses it: "C3P0" may come back as "C-3PO", "See Threepio" or "C three P O",
// "Skynet" as "Sky Net" or "Skylit", "WALL-E" as "Wally". A name and what was heard are both turned into how they
// sound, and compared that way.

/** words said before a name that are not part of the request: "Hey Skynet", "Okay, so, Skynet" */
const FILLER = new Set(["hey", "hay", "hi", "hello", "ok", "okay", "oh", "so", "um", "uh", "er", "well", "right", "excuse", "me", "dear"]);
/** greetings whisper may write joined to the name: "Hayskynet", "Heyskynet", "Okayskynet" */
const GREETING_PREFIX = /^(hey|hay|hi|okay|ok|oh)(?=\p{L}{3})/iu;
/** how many words a name may be split into when heard: "Sky net", "C. O. S.", "Central Operating System" */
const NAME_WORD_COUNTS = [1, 2, 3, 4];
/** a loose key at least this long may differ from the name's by one sound; at LONG_NAME by two ("Threepio") */
const FUZZY_NAME = 5;
const LONG_NAME = 8;

const LETTER_SOUNDS: Record<string, string> = {
  a: "ay", b: "bee", c: "see", d: "dee", e: "ee", f: "ef", g: "jee", h: "aitch", i: "eye", j: "jay", k: "kay", l: "el",
  m: "em", n: "en", o: "oh", p: "pee", q: "cue", r: "ar", s: "ess", t: "tee", u: "you", v: "vee", w: "doubleyou",
  x: "ex", y: "why", z: "zed",
};
/** a zero in a name is said like the letter O ("C3P0") */
const DIGIT_SOUNDS = ["oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const WORD_GAP = /[\s—–]+/;
const LETTERS_OR_DIGITS = /\p{L}+|\p{N}+/gu;
const ONLY_DIGITS = /^\p{N}+$/u;
const ACRONYM = /^\p{Lu}{2,4}$/u;
const ACCENT = /\p{M}/gu;
/** spellings that sound alike, rewritten to one of them */
const SAME_SOUND: [RegExp, string][] = [
  [/ph/g, "f"], [/ck/g, "k"], [/[cq]/g, "k"], [/z/g, "s"], [/x/g, "ks"], [/ee|ea|ie|ey|y(?![aeiou])/g, "i"],
];
const DOUBLED_LETTER = /(.)\1+/g;
const VOWEL_RUN = /[aeiou]+/g;
const H_AFTER_VOWEL = /(?<=a)h/g;

const LEADING_PUNCTUATION = /^[\s,.;:!?-]+/;
const TRAILING_PAUSE = /[\s,;:-]+$/;
const TRAILING_COMMA = /[,;:]$/;
const ENDS_LIKE_SENTENCE = /[?!.]$/;

const spellOut = (part: string) => ONLY_DIGITS.test(part)
  ? [...part].map((d) => DIGIT_SOUNDS[Number(d)] ?? d).join("")
  : [...part.toLowerCase()].map((c) => LETTER_SOUNDS[c] ?? c).join("");

/** the ways a written word may be said. A letter on its own and letters next to digits are said by their names
 * ("C3P0": see three pee oh); a short word in capitals may be said either way ("COS": koss, or see oh ess). */
function sayings(word: string): string[] {
  const parts = word.normalize("NFKD").replace(ACCENT, "").match(LETTERS_OR_DIGITS) ?? [];
  if (!parts.length) return [];
  const withDigits = parts.some((p) => ONLY_DIGITS.test(p));
  const said = parts.map((p) => (withDigits || p.length === 1 || ONLY_DIGITS.test(p) ? spellOut(p) : p.toLowerCase())).join("");
  const spelled = parts.map(spellOut).join("");
  return ACRONYM.test(parts.join("")) && spelled !== said ? [said, spelled] : [said];
}

/** two keys for how a saying sounds: strict keeps the vowels, loose keeps only where they are */
function soundKeys(saying: string): { strict: string; loose: string } {
  let strict = saying;
  for (const [spelling, sound] of SAME_SOUND) strict = strict.replace(spelling, sound);
  strict = strict.replace(DOUBLED_LETTER, "$1");
  const loose = strict.replace(VOWEL_RUN, "a").replace(H_AFTER_VOWEL, "").replace(DOUBLED_LETTER, "$1");
  return { strict, loose };
}

/** how WORDS may sound together: every combination of their sayings */
function spanKeys(words: string[]): { strict: string; loose: string }[] {
  let combos = [""];
  for (const w of words) {
    const ways = sayings(w);
    if (!ways.length) continue;
    combos = combos.flatMap((c) => ways.map((way) => c + way));
  }
  return combos.filter(Boolean).map(soundKeys);
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** How far WORDS sound from the name: 0 when they sound the same, the number of sounds that differ when the name is
 * long enough to allow it (one, two from LONG_NAME), Infinity when they do not match. Short names must sound the same. */
function nameDistance(words: string[], name: { strict: string; loose: string }[]): number {
  let best = Infinity;
  for (const heard of spanKeys(words)) for (const want of name) {
    if (heard.strict === want.strict) return 0;
    if (want.loose.length < FUZZY_NAME) continue;
    const d = editDistance(heard.loose, want.loose);
    if (d <= (want.loose.length >= LONG_NAME ? 2 : 1)) best = Math.min(best, d);
  }
  return best;
}

/** Is a heard phrase addressed to the assistant, called by any of NAMES (its name and other forms)? The name must
 * open the phrase (after words like "hey" or "okay"; said twice counts once) or close it; a name in the middle of a
 * sentence is only a mention. Returns the request without the name ("" when the name was said alone), or null when
 * the phrase is not addressed to the assistant. */
export function addressed(transcript: string, names: string | string[]): string | null {
  const wanted = (Array.isArray(names) ? names : [names]).map((n) => spanKeys(n.trim().split(WORD_GAP))).filter((k) => k.length);
  if (!wanted.length) return null;
  const words = transcript.trim().split(WORD_GAP).filter(Boolean);
  const distance = (from: number, count: number) => from < 0 || from + count > words.length ? Infinity
    : Math.min(...wanted.map((name) => nameDistance(words.slice(from, from + count), name)));
  /** how many words from FROM are the name (0: none): the closest match, the longer one when two are as close */
  const nameAt = (from: number) => {
    let best = 0, bestDistance = Infinity;
    for (const count of NAME_WORD_COUNTS) {
      const d = distance(from, count);
      if (d <= bestDistance && d < Infinity) { best = count; bestDistance = d; }
    }
    return best;
  };
  const tidy = (ws: string[]) => ws.join(" ").replace(LEADING_PUNCTUATION, "").replace(TRAILING_PAUSE, "").trim();
  const isFiller = (w: string) => FILLER.has(sayings(w)[0] ?? "");

  let i = 0;
  while (i < words.length && isFiller(words[i]) && !nameAt(i)) i++;
  if (i < words.length && !nameAt(i) && GREETING_PREFIX.test(words[i])) {
    const unjoined = words[i].replace(GREETING_PREFIX, "");
    if (wanted.some((name) => nameDistance([unjoined], name) < Infinity)) words[i] = unjoined;
  }
  if (i < words.length && nameAt(i)) {
    let after = i + nameAt(i);
    while (after < words.length && nameAt(after)) after += nameAt(after);
    return tidy(words.slice(after));
  }
  const lastWord = words.at(-1) ?? "";
  const sentenceMark = ENDS_LIKE_SENTENCE.test(lastWord) ? lastWord.slice(-1) : "";
  let count = 0, bestDistance = Infinity;
  for (const n of NAME_WORD_COUNTS) {
    const d = words.length - n > 0 ? distance(words.length - n, n) : Infinity;
    if (d <= bestDistance && d < Infinity) { count = n; bestDistance = d; }
  }
  if (!count) return null;
  const request = tidy(words.slice(0, words.length - count)).replace(TRAILING_COMMA, "");
  return ENDS_LIKE_SENTENCE.test(request) ? request : request + sentenceMark;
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

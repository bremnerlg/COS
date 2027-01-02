/**
 * voice: push-to-talk dictation, a classic robot voice for replies, and a wake word. All audio work is done by
 * ~/.local/bin/cos-voice (whisper.cpp or Superwhisper for speech recognition, espeak-ng and sox for the voice),
 * so nothing here touches the GPU or blocks the TUI.
 *  - alt+v   start dictating; press again to finish. Dictation also ends by itself (at a pause after a sentence by
 *            default). The words go into the prompt box. End with "send it" to send, say "scratch that" to take the
 *            last dictation back.
 *  - alt+s   stop speaking, cancel a recording and leave conversation mode (/voice stop does the same)
 *  - the wake word (/voice wake): while Pi is open and idle, the microphone listens for the name of the model in
 *    use (C3P0, WALL-E, COS or Skynet unless renamed with /name).
 *    "NAME, what time is it?" sends the request; the name alone beeps and listens for one. Anything said without the
 *    name is ignored. The microphone is off while the model works and while the voice speaks.
 *  - replies are spoken sentence by sentence while they stream (only the answer text: never thinking or tool output;
 *    code blocks and tables are described). An interrupt (alt+s, a new prompt, starting to dictate) cuts the voice
 *    off and silences the rest of that reply; the reply to what you said or typed next is spoken.
 *  - Options › Voice › Voice settings (or /voice alone) lists every setting; each change is saved as the default in
 *    ~/.config/cos/voice.json
 *    (install.sh writes the first one). SUBCOMMANDS are typed shortcuts; /say TEXT speaks anything.
 *  - cos --voice speaks replies for this session only.
 * Installed as extensions/voice/index.ts only when voice is chosen in install.sh; speech-text.ts holds the text rules
 * (tests/speech_text.test.ts). While the voice is on, the model gets spoken-answer rules: answer first with an example,
 * references after it, and a lookup announced before it runs. The voice does not depend on the model: it follows
 * Pi's message stream, so every model in the /model picker is spoken the same way. ENCY_VOICE_BIN points at another
 * engine (tests). COS_VOICE_OFF=1 makes a COS with a user interface behave like a print run: no spoken replies (unless
 * --voice) and no wake word. cos-chat sets it, since the COS panel speaks its answers itself and nobody calls its
 * hidden COS by name.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Page } from "../options/menu.ts";
import { OPEN_EVENT, PAGE_EVENT } from "../options/panel.ts";
import { loadIdentity, saveName, validName } from "../persona/identity.ts";
import { ConversationContext, SentenceChunker, addressed, messageText, spokenCommand } from "./speech-text.ts";

const INSTALLED = join(homedir(), ".local/bin/cos-voice");
const BIN = process.env.ENCY_VOICE_BIN || (existsSync(INSTALLED) ? INSTALLED : "cos-voice");
const SETTINGS = join(homedir(), ".config/cos/voice.json");
/** cos-chat's COS (COS_VOICE_OFF=1): the panel speaks its answers, and nobody is there to call it by name */
const voiceOff = () => process.env.COS_VOICE_OFF === "1";
// what is on screen, for the dictation prompt: cos-voice primes whisper with the terms of this conversation
const CONTEXT = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "cos-voice", "context.txt");
// the typed /voice shortcuts, for tab completion; every setting is also in the /voice menu
const SUBCOMMANDS: Record<string, string> = {
  on: "speak replies",
  off: "stop speaking replies",
  stop: "stop speaking now and cancel dictation (alt+s)",
  preset: "change the voice",
  speed: "words per minute, or default",
  name: "the assistant's name, which is also its wake word",
  wake: "listen for the assistant's name (toggle)",
  converse: "hands-free conversation (toggle)",
  check: "speak a sentence and recognize it: checks the whole voice setup",
};
// how dictation ends (the saved "stop" setting; VOICE_STOP for cos-voice)
const UNTIL: Record<string, string> = {
  pause: "at a pause after a sentence, or at a stop phrase",
  phrase: "at a stop phrase: \"send it\" or \"stop listening\"",
  key: "when alt+v is pressed again",
};
const TOOL_PHRASE: Record<string, string> = {
  lookup: "Checking the library.", lookup_open: "Reading a source.", bash: "Running a command.", read: "Reading a file.",
  write: "Writing a file.", edit: "Editing a file.", grep: "Searching.", find: "Searching.", vote: "Double-checking.",
};
const TOOL_PHRASE_AFTER_MS = 4000;     // say what a tool is doing only when it takes this long
const CONVERSE_WAIT_S = 20;            // conversation mode gives up when nothing is said for this long
const WAKE_WAIT_S = 600;               // one wake-word recording waits for speech and lasts at most this long,
                                       // then starts over
const WAKE_STOP_WAIT_MS = 3000;        // dictation waits at most this long for a cancelled wake recording to end
const REQUEST_WAIT_S = 8;              // after the name alone: how long to wait for the request

type Settings = { speak: boolean; preset: string; speed?: number; brief: boolean; autosend: boolean; stop: string; wake: boolean };
type Out = { code: number; out: string; err: string };

// spoken replies and the wake word start on; /voice off and /voice wake turn them off, and that choice is saved
export const SAY_EVENT = "cos:say";                 // pi.events: text other extensions want spoken
export const DEFAULTS: Settings = { speak: true, preset: "robot", brief: false, autosend: false, stop: "pause", wake: true };

function loadSettings(): Settings {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS, "utf8")) }; } catch { return { ...DEFAULTS }; }
}

function saveSettings(s: Settings): void {
  try { mkdirSync(dirname(SETTINGS), { recursive: true }); writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + "\n"); }
  catch { /* read-only home: settings last for this session */ }
}

/** run cos-voice; the child is handed to onChild so it can be killed */
const POSIX = process.platform !== "win32";
function killChild(p: ChildProcess | null): void {
  if (!p) return;
  try {
    // a child started detached leads its own process group: stop sox, whisper and players with it
    if (POSIX && p.pid) process.kill(-p.pid, "SIGTERM");
    else p.kill();
  } catch {
    try { p.kill(); } catch { /* gone */ }
  }
}

// detached children leave Pi's process group and session, so a terminal hangup or Pi's exit no longer reaches them
const live = new Set<ChildProcess>();
process.once("exit", () => { for (const p of live) killChild(p); });

function voice(args: string[], env: Record<string, string> = {}, onChild?: (c: ChildProcess) => void): Promise<Out> {
  return new Promise((resolve) => {
    let p: ChildProcess;
    try { p = spawn(BIN, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env }, detached: POSIX }); }
    catch (e) { resolve({ code: 127, out: "", err: String(e) }); return; }
    live.add(p);
    p.on("exit", () => live.delete(p));
    let out = "", err = "";
    p.stdout?.on("data", (d) => (out += d));
    p.stderr?.on("data", (d) => (err += d));
    p.on("error", (e) => resolve({ code: 127, out, err: err + String(e) }));
    p.on("close", (code, sig) => resolve({ code: code ?? (sig === "SIGINT" ? 130 : 1), out: out.trim(), err: err.trim() }));
    onChild?.(p);
  });
}

/** The Voice settings page's id in Options (the voice.settings setting opens it). */
export const VOICE_PAGE = "voice.settings";

export default function (pi: ExtensionAPI) {
  let settings = loadSettings();
  let sessionSpeak = false;          // --voice: this session only
  let ui: ExtensionContext["ui"] | undefined;
  let idle = () => true;
  let model: string | undefined;     // the model in use: its name is the wake word and is spoken as a word

  // ---------- speaking ----------
  const queue: string[] = [];
  let speaking: ChildProcess | null = null;
  let gen = 0;                       // bumped by stopSpeech so in-flight sentences are dropped
  let drained: (() => void)[] = [];
  const freshChunker = () => new SentenceChunker({ brief: settings.brief, name: loadIdentity(model).name });
  let chunker = freshChunker();
  let presetList: [string, string][] | null = null;   // name, description
  let warnedSilent = false;          // say "the voice is missing" once per session, not once per sentence

  // Stopping the voice does not stop the model: hush what is still streaming in.
  let hushRun = false;               // an interrupt (alt+s, a new prompt, starting to dictate): the rest of this
                                     // reply stays silent; the next prompt to enter speaks again (agent_start of
                                     // a new run, or message_start of a prompt Pi steers into this one)
  // spoken replies need someone at the screen: a print or json run (cos -p) ends when the reply does and would cut its
  // own voice off mid-sentence, so it speaks only when started with --voice; so does cos-chat's COS (COS_VOICE_OFF),
  // whose answers the panel speaks itself
  const speakOn = () => (settings.speak && hasUI) || sessionSpeak;
  const voiceActive = () => (speakOn() || converse) && !hushRun;
  const sayEnv = (): Record<string, string> => (settings.speed ? { VOICE_SPEED: String(settings.speed) } : {});

  let pumping = false;               // one worker speaks the queue; stopSpeech retires it by bumping gen
  const toolTimers = new Map<string, ReturnType<typeof setTimeout>>();   // "Checking the library." after a wait
  function clearToolTimers(): void { for (const t of toolTimers.values()) clearTimeout(t); toolTimers.clear(); }

  function enqueue(sentences: string[]): void {
    if (!sentences.length) return;
    queue.push(...sentences);
    if (!pumping) void pump();
  }

  async function pump(): Promise<void> {
    cancelWake();                    // the microphone rests while the voice speaks
    pumping = true;
    const my = gen;
    while (queue.length && my === gen) {
      const s = queue.shift()!;
      let mine: ChildProcess | null = null;
      const r = await voice(["say", "--preset", settings.preset, "--", s], sayEnv(), (c) => { mine = c; speaking = c; setStatus(); });
      if (speaking === mine) speaking = null;
      // an unknown preset (one a reinstall left out), no espeak-ng, no audio device, no engine
      if (my === gen && (r.code === 1 || r.code === 3 || r.code === 5 || r.code === 127)) {
        if (!warnedSilent) notify(r.err || "cos-voice is not installed (run install.sh with voice on)", "warning");
        warnedSilent = true; queue.length = 0;
      }
    }
    if (my !== gen) return;          // stopped: a newer worker (if any) owns the queue now
    pumping = false; setStatus();
    releaseDrained();
    resumeWake();
  }

  function releaseDrained(): void { const d = drained; drained = []; d.forEach((f) => f()); }
  const untilQuiet = () => (pumping ? new Promise<void>((r) => drained.push(r)) : Promise.resolve());

  function stopSpeech(): void {
    const active = pumping || speaking !== null || rec !== null;
    gen++; pumping = false; queue.length = 0; chunker = freshChunker(); clearToolTimers();
    if (active) spawnSync(BIN, ["stop"], { stdio: "ignore", timeout: 3000 });   // first: it stops the whole player tree
    if (speaking) { killChild(speaking); speaking = null; }
    releaseDrained();
    setStatus();
    resumeWake();                    // a stopped worker does not reach the pump's resumeWake
  }

  /** the assistant's name and the other names it answers to */
  const allNames = () => { const id = loadIdentity(model); return id.name ? [id.name, ...id.aliases] : []; };

  // ---------- dictation ----------
  let rec: { child: ChildProcess | null; started: number; timer?: ReturnType<typeof setInterval> } | null = null;
  let transcribing = false;
  let beforeDictation = "";          // editor text before the last dictation, for "scratch that"
  let converse = false;
  const conversation = new ConversationContext();

  /** write the conversation and the prompt box for cos-voice; an empty file when there is nothing yet. NAME (the
   * assistant's name and its other forms) goes into whisper's prompt as VOICE_NAMES. */
  function writeContext(name = allNames().join(", ")): Record<string, string> {
    const names: Record<string, string> = name ? { VOICE_NAMES: name } : {};
    try { mkdirSync(dirname(CONTEXT), { recursive: true }); writeFileSync(CONTEXT, `${name ? `${name}. ` : ""}${conversation.with(ui?.getEditorText() ?? "")}`); }
    catch { return names; }
    return { ...names, VOICE_CONTEXT: CONTEXT };
  }

  /** record and handle one dictation (WAIT: hands-free, nobody is at the keyboard). Resolves true when a message was
   * sent, false when none was, and null when another recording was already running. */
  async function startListening(wait?: number): Promise<boolean | null> {
    if (rec || transcribing) return null;
    cancelWake();                    // one recording at a time
    stopSpeech();                    // never record the assistant's own voice
    hushRun = !idle();               // dictating over a running reply: the rest of it stays silent
    rec = { child: null, started: Date.now() };
    rec.timer = setInterval(() => setStatus(), 200);
    setStatus();
    await wakeEnded();               // until then the wake recording has the microphone and cos-voice's listen lock
    const stop = wait && settings.stop === "key" ? "pause" : settings.stop;   // hands-free: no alt+v to end it
    const args = ["listen", "--stop", stop, ...(wait ? ["--wait", String(wait)] : [])];
    const r = await voice(args, writeContext(), (c) => rec && (rec.child = c));
    if (rec?.timer) clearInterval(rec.timer);
    rec = null; transcribing = false; setStatus();
    if (r.code === 130) { requestFromWake = false; if (converse) endConverse("conversation mode off"); resumeWake(); return false; }
    if (r.code !== 0) { requestFromWake = false; notify(r.err || `dictation failed (exit ${r.code})`, "warning"); if (converse) endConverse(); resumeWake(); return false; }
    const sent = handleTranscript(r.out);
    resumeWake();
    return sent;
  }

  function finishListening(): void {
    if (!rec) return;
    transcribing = true; setStatus();
    spawnSync(BIN, ["finish"], { stdio: "ignore", timeout: 3000 });
  }

  /** a dictated transcript into the prompt box, or sent; true when a message was sent */
  function handleTranscript(raw: string): boolean {
    if (!raw) {
      requestFromWake = false;
      if (converse) endConverse("no speech heard; conversation mode off");
      else notify("no speech heard", "info");
      return false;
    }
    const { text, action } = spokenCommand(raw);
    if (action === "drop") {                                         // "... scratch that": this dictation only
      requestFromWake = false;
      notify('dictation dropped ("scratch that")', "info");
      return false;
    }
    if (requestFromWake) {                                           // asked for by the name: sent on its own,
      requestFromWake = false;                                       // whatever is in the prompt box stays there
      if (action === null || action === "send") { if (text) { send(text); return true; } }
      return false;
    }
    const current = ui?.getEditorText() ?? "";
    if (action === "clear") { ui?.setEditorText(beforeDictation); return false; }
    beforeDictation = current;
    const combined = [current.trim(), text].filter(Boolean).join(" ");
    // "... stop listening": what came before it is kept in the prompt box, not sent
    if (action === "stop") { if (text) ui?.setEditorText(combined); endConverse("conversation mode off"); return false; }
    if (action === "send" || settings.autosend || converse) {
      if (!combined) return false;
      ui?.setEditorText("");
      send(combined);
      return true;
    }
    ui?.setEditorText(combined);
    return false;
  }

  // ---------- conversation mode ----------
  function setConverseWidget(state: string | undefined): void {
    try { ui?.setWidget("voice", state ? [`voice conversation: ${state}   (alt+s or "stop listening" to end)`] : undefined); }
    catch { /* no UI */ }
  }

  function endConverse(msg?: string): void {
    if (!converse) return;
    converse = false; setConverseWidget(undefined);
    if (msg) notify(msg, "info");
    resumeWake();
  }

  /** listen for the next turn; a turn that sends nothing ("scratch that") is listened for again */
  async function converseListen(): Promise<void> {
    while (converse) {
      await untilQuiet();
      if (!converse) return;
      setConverseWidget("🎙 listening");
      const sent = await startListening(CONVERSE_WAIT_S);
      if (!converse) return;
      if (sent !== false) { setConverseWidget("🧠 thinking"); return; }
    }
  }

  // ---------- wake word ----------
  // One quiet recording at a time while Pi is idle and nothing else uses the microphone or the speaker; a phrase that
  // calls the assistant by name is sent (or, the name alone, followed by a short dictation). Anything that needs the
  // microphone or the speaker first cancels the wake recording; the loop resumes when Pi is idle and quiet again.
  let wakeChild: ChildProcess | null = null;
  let wakeRun: Promise<Out> | null = null;   // the wake recording, until its cos-voice has exited
  let waking = false;
  let wakeAgain = false;             // asked to resume while the last wake recording was still ending
  let requestFromWake = false;       // the next dictation was asked for by the name: send it
  let wakeFailures = 0;              // wake recordings that failed in a row
  let wakeCancelled = false;         // cancelWake ended the wake recording: its exit code is not a failure
  let hasUI = true;                  // false in json and print runs and with COS_VOICE_OFF: nobody is there to call it
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const wakeName = () => loadIdentity(model).name;
  const wakeReady = () => settings.wake && hasUI && !!wakeName() && !converse && idle() && !rec && !transcribing && !pumping && !speaking;

  function resumeWake(delay = 300): void {
    if (!settings.wake) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => { wakeTimer = undefined; void wakeLoop(); }, delay);
  }

  function cancelWake(): void {
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = undefined; }
    if (waking || wakeChild) wakeCancelled = true;
    if (wakeChild) killChild(wakeChild);
  }

  /** resolves once the wake recording cancelWake stopped has exited, or after WAKE_STOP_WAIT_MS */
  async function wakeEnded(): Promise<void> {
    if (!wakeRun) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([wakeRun, new Promise<void>((r) => { timer = setTimeout(r, WAKE_STOP_WAIT_MS); })]);
    clearTimeout(timer);
  }

  async function wakeLoop(): Promise<void> {
    // a cancelled recording ends only when its sox and whisper let go of its output: resume once it has
    if (waking) { wakeAgain = true; return; }
    waking = true; wakeAgain = false;
    try {
      while (wakeReady()) {
        setStatus();
        const names = allNames();
        const ctxEnv = writeContext(names.join(", "));               // whisper's prompt: the name and its other forms
        wakeCancelled = false;
        wakeRun = voice(["listen", "--stop", "pause", "--wait", String(WAKE_WAIT_S), "--max", String(WAKE_WAIT_S)],
          { ...ctxEnv, VOICE_EARCONS: "0" }, (c) => { wakeChild = c; setStatus(); });
        const r = await wakeRun;
        wakeRun = null; wakeChild = null;
        if (r.code === 130 || wakeCancelled) { wakeFailures = 0; break; }   // cancelled: whoever cancelled resumes it
        if (r.code !== 0) {
          // 2: no speech recognition, 3: the microphone cannot be opened: no point in trying again. Anything else (a
          // recording that could not be read) is tried again after a pause, and gives up after three in a row
          wakeFailures++;
          if (r.code === 2 || r.code === 3 || wakeFailures >= 3) {
            notify(`wake word off: ${r.err || `listening failed (exit ${r.code})`}`, "warning"); settings.wake = false; wakeFailures = 0;
          } else resumeWake(5000);
          break;
        }
        wakeFailures = 0;
        const request = addressed(r.out, names);
        if (request === null || !settings.wake) continue;            // not addressed to the assistant
        if (request) { send(request); break; }
        await voice(["beep", "start"]);
        if (wakeCancelled || !wakeReady()) break;
        requestFromWake = true;
        void startListening(REQUEST_WAIT_S);
        break;
      }
    } finally {
      waking = false; setStatus();
      if (wakeAgain) { wakeAgain = false; resumeWake(); }
    }
  }

  function send(text: string): void {
    if (idle()) pi.sendUserMessage(text); else pi.sendUserMessage(text, { deliverAs: "followUp" });
  }

  // ---------- UI helpers ----------
  function notify(msg: string, kind: "info" | "warning" | "error" = "info"): void {
    try { ui?.notify(msg, kind); } catch { /* no UI */ }
  }

  function setStatus(): void {
    let s: string | undefined;
    if (rec && !transcribing) s = `● REC ${((Date.now() - rec.started) / 1000).toFixed(1)}s  alt+v finish · alt+s cancel`;
    else if (rec || transcribing) s = "… transcribing";
    else if (speaking) s = `🔊 ${settings.preset}  alt+s stop`;
    else if (wakeChild || settings.wake) s = `👂 say "${wakeName()}"${speakOn() ? ` · voice: ${settings.preset}` : ""}`;
    else if (speakOn()) s = `voice: ${settings.preset}`;
    try { ui?.setStatus("voice", s); } catch { /* no UI */ }
  }

  function presetInfo(): [string, string][] {
    if (presetList) return presetList;
    const r = spawnSync(BIN, ["presets"], { encoding: "utf8", timeout: 3000 });
    presetList = (r.stdout || "").split("\n").filter(Boolean).map((l) => { const [n, d = ""] = l.split("\t"); return [n, d]; });
    return presetList;
  }
  const presets = () => presetInfo().map(([n]) => n);

  /** what the speech engine has: recognizer and espeak-ng; "" when all is well */
  async function engineProblems(): Promise<string> {
    const r = await voice(["status"]);
    if (r.code !== 0) return r.err || `cos-voice status failed (exit ${r.code})`;
    const eng = Object.fromEntries(r.out.split("\n").map((l) => l.split("=", 2)).filter((kv) => kv.length === 2));
    const out: string[] = [];
    if (eng.stt === "none") out.push("speech recognition is not installed: dictation and the wake word need it (re-run install.sh)");
    if (eng.espeak === "no") out.push("espeak-ng is missing, so nothing can be spoken: re-run install.sh with voice on");
    return out.join("\n");
  }

  // ---------- settings (the /voice menu and its shortcuts) ----------
  const onOff = (b: boolean) => (b ? "on" : "off");
  const speedText = () => (settings.speed ? `${settings.speed} words a minute` : "the voice's own");
  // each setting: its name, its value, and what Enter does: toggle flips it in place, run asks in a dialog
  type Item = { name: string; value: () => string; toggle?: boolean; run: (ctx: ExtensionContext) => Promise<void> | void };
  const ITEMS: Item[] = [
    { name: "Spoken replies", value: () => onOff(speakOn()), toggle: true, run: () => setSpeak(!speakOn()) },
    { name: "Voice", value: () => settings.preset, run: async (ctx) => { const v = await pickFrom(ctx, "Voice", presetInfo().map(([n, d]) => `${n}  ${d}`)); if (v) setPreset(v.split(/\s+/)[0]); } },
    { name: "Speed", value: speedText, run: async (ctx) => { const v = await ctx.ui.input("Words per minute (80 to 450), or default", String(settings.speed ?? "")); if (v !== undefined) setSpeed(v.trim()); } },
    { name: "Long replies", value: () => (settings.brief ? "first paragraph only" : "spoken in full"), toggle: true, run: () => setBrief(!settings.brief) },
    { name: "Dictated words", value: () => (settings.autosend ? "sent straight away" : "go into the prompt box"), toggle: true, run: () => setAutosend(!settings.autosend) },
    { name: "Dictation ends", value: () => UNTIL[settings.stop], run: async (ctx) => { const v = await pickFrom(ctx, "Dictation ends", Object.entries(UNTIL).map(([k, d]) => `${k}  ${d}`)); if (v) setUntil(v.split(/\s+/)[0]); } },
    { name: "Wake word", value: () => (settings.wake ? `on, say "${wakeName() || "?"}"` : "off"), toggle: true, run: () => setWake(!settings.wake) },
    { name: "Name", value: () => wakeName() || "none", run: async (ctx) => { const v = await ctx.ui.input("The assistant's name (its wake word)", wakeName()); if (v !== undefined) setName(v.trim()); } },
    { name: "Check the voice setup (speak a sentence and recognize it)", value: () => "", run: () => check() },
  ];

  /** The Voice settings page of Options: a row per item (the voice.settings setting opens it). */
  const voicePage = (ctx: ExtensionContext): Page => ({
    id: VOICE_PAGE,
    title: "Voice settings",
    header: () => (engineNote ? [engineNote] : []),
    rows: () => ITEMS.map((i, n) => ({
      id: `voice:${n}`, label: i.name, value: i.value(), help: "Saved as the defaults · applies now",
      ...(i.toggle ? { cycle: () => { i.run(ctx); setStatus(); } } : { run: async () => { await i.run(ctx); setStatus(); } }),
    })),
  });
  let engineNote = "";                                                // what is missing for speech, shown above the rows

  async function pickFrom(ctx: ExtensionContext, title: string, options: string[]): Promise<string | undefined> {
    return ctx.ui.select(title, options);
  }

  /** /voice alone: the Voice settings page of Options, with what is missing for speech above it */
  async function menu(ctx: ExtensionContext): Promise<void> {
    engineNote = await engineProblems();
    pi.events?.emit(OPEN_EVENT, { id: VOICE_PAGE, ctx });
  }

  function setSpeak(on: boolean): void {
    settings.speak = on; if (!on) { sessionSpeak = false; stopSpeech(); }
    saveSettings(settings); notify(on ? `replies will be spoken (${settings.preset})` : "replies will not be spoken");
  }
  function setPreset(p: string): void {
    if (!presets().includes(p)) { notify(`voices: ${presets().map((v) => (v === settings.preset ? `${v} (current)` : v)).join(", ")}`, p ? "warning" : "info"); return; }
    settings.preset = p; saveSettings(settings); enqueue([`Voice set to ${p}.`]);
  }
  function setSpeed(arg: string): void {
    const n = Number(arg);
    if (!arg) { notify(`speed: ${speedText()} (/voice speed default resets it)`); return; }
    if (arg === "default") settings.speed = undefined;
    else if (!Number.isFinite(n) || n < 80 || n > 450) { notify("speed is words per minute, 80 to 450, or default", "warning"); return; }
    else settings.speed = n;
    saveSettings(settings); notify(`speed: ${speedText()}`);
  }
  function setBrief(on: boolean): void {
    settings.brief = on; saveSettings(settings);
    notify(on ? "long replies: only the first paragraph is spoken" : "replies are spoken in full");
  }
  function setAutosend(on: boolean): void {
    settings.autosend = on; saveSettings(settings);
    notify(`dictation ${on ? "is sent straight away" : "goes into the prompt box"}`);
  }
  function setUntil(m: string): void {
    if (!(m in UNTIL)) { notify(`dictation ends ${UNTIL[settings.stop]}\n` + Object.entries(UNTIL).map(([k, d]) => `  /voice until ${k}: ${d}`).join("\n"), m ? "warning" : "info"); return; }
    settings.stop = m; saveSettings(settings); notify(`dictation ends ${UNTIL[m]}`);
  }
  function setWake(on: boolean): void {
    if (on && !wakeName()) { notify("the wake word is the name of the model in use: give it one first (/voice name NAME)", "warning"); return; }
    settings.wake = on; saveSettings(settings);
    if (on) { notify(`listening for "${wakeName()}" whenever Pi is idle`); resumeWake(0); }
    else { cancelWake(); notify("wake word off"); }
  }
  function setName(name: string): void {
    const id = loadIdentity(model);
    if (!model) { notify("no model is selected", "warning"); return; }
    if (!name) { notify(id.name ? `the assistant is called ${id.name}` : "the assistant has no name yet: /voice name NAME"); return; }
    if (!validName(name)) { notify("a name is 1 to 30 letters, digits, spaces or hyphens", "warning"); return; }
    saveName(model, name); chunker = freshChunker();
    notify(settings.wake ? `the assistant is called ${name}; say "${name}" to wake it` : `the assistant is called ${name}`);
    if (settings.wake) { cancelWake(); resumeWake(); }
  }
  async function check(): Promise<void> {
    notify("checking the voice: speaking a sentence and recognizing it ...");
    const r = await voice(["selftest"]);
    notify((r.out + (r.err ? `\n${r.err}` : "")).trim() || `exit ${r.code}`, r.code === 0 ? "info" : "warning");
  }

  function stopAll(): void {
    endConverse("conversation mode off");                           // first, so the listen loop does not resume
    stopSpeech();
    hushRun = !idle();                                              // the model may still be writing
  }

  const remember = (ctx: ExtensionContext) => { ui = ctx.ui; idle = () => ctx.isIdle(); model = ctx.model?.id ?? model; hasUI = ctx.hasUI !== false && !voiceOff(); };

  // ---------- events ----------
  pi.registerFlag("voice", { description: "Speak replies aloud (robot voice)", type: "boolean", default: false });

  pi.on("session_start", async (_e, ctx) => {
    remember(ctx);
    settings = loadSettings();
    sessionSpeak = pi.getFlag("voice") === true;
    setStatus();
    if (settings.wake) resumeWake(1000);
    pi.events?.emit(PAGE_EVENT, { id: VOICE_PAGE, page: voicePage });
  });

  pi.on("input", async (event, ctx) => {
    remember(ctx);
    conversation.add(event.text);
    if (event.source !== "interactive") return;
    stopSpeech();                                                   // a new prompt cuts the voice off,
    hushRun = !idle();                                              // and the rest of that reply stays silent
  });

  pi.on("model_select", async (event) => {                     // another model answers to another name
    model = event.model?.id ?? model; chunker = freshChunker();
    if (settings.wake) { cancelWake(); resumeWake(); }
  });

  pi.on("agent_start", async () => { hushRun = false; cancelWake(); });   // the microphone rests while the model works
  // another extension's short spoken line (the desktop extension after an instant command): spoken like a reply, and
  // the microphone listens again afterwards; with replies silent, only the listening resumes. No model turn ends here,
  // so agent_settled never comes: conversation mode listens for the next turn from here (once the line is spoken).
  pi.events?.on(SAY_EVENT, (text: unknown) => {
    const speak = typeof text === "string" && text.trim() && voiceActive();
    if (speak) enqueue([text.trim()]);
    if (converse) { if (!rec && !transcribing) void converseListen(); }
    else if (!speak) resumeWake();
  });
  pi.on("session_compact", async () => { resumeWake(); });         // Pi is not idle while it compacts: listen again after

  pi.on("message_start", async (event) => {
    // a prompt typed or dictated while the model was writing enters the run here, without a new agent_start (Pi
    // steers it in, or delivers it as a follow-up): the reply to it is spoken
    if (event.message.role === "user") { hushRun = false; return; }
    if (event.message.role !== "assistant") return;
    chunker = freshChunker();
  });

  pi.on("message_update", async (event) => {
    if (!voiceActive()) return;
    const e = event.assistantMessageEvent;
    if (e.type === "text_delta") enqueue(chunker.push(e.delta));      // thinking_delta is never spoken
  });

  pi.on("message_end", async (event) => {
    if (event.message.role !== "assistant") return;
    conversation.add(messageText(event.message.content));
    if (!voiceActive()) return;
    enqueue(chunker.flush());
  });

  // ---------- spoken-reply rules ----------
  // A spoken reply is heard, not read: the answer must come first (with an example), references after it, and a
  // lookup is announced before it runs, so the user knows a wait is coming. Brief mode speaks only the first
  // paragraph, which then has to stand alone as the answer.
  // The rules reach the model as a hidden message when they change (and again after a compaction), not in the system
  // prompt: a changed system prompt makes the local server process the whole conversation again.
  const spokenRules = (brief: boolean) =>
    `# Spoken replies
The user hears this reply read aloud and cannot skim it.
- Answer the question itself in the first paragraph, directly, with a concrete example when one helps. Sources and
  references come after the answer, never instead of it: "see the following references" alone is not an answer.
- If the question needs a lookup or a search, say in one short sentence that you are looking it up before you
  call the tool, so the user knows a wait is coming.${brief ? "\n- Only the first paragraph is spoken in full: it must stand alone as the answer." : ""}`;

  const OFF_RULES = "# Spoken replies are off\nReplies are read on screen again; the spoken-reply rules no longer apply.";
  let rulesSent = "";                             // what the model was last told: "", "on", "brief" or "off"
  pi.on("session_start", async () => { rulesSent = ""; });
  pi.on("session_compact", async () => { rulesSent = ""; });   // the summary may have dropped them
  pi.on("before_agent_start", async () => {
    const want = speakOn() || converse ? (settings.brief ? "brief" : "on") : rulesSent ? "off" : "";
    if (want === rulesSent) return;
    rulesSent = want;
    return { message: { customType: "voice-rules", content: want === "off" ? OFF_RULES : spokenRules(want === "brief"), display: false } };
  });

  pi.on("tool_execution_start", async (event) => {
    if (!voiceActive()) return;
    const phrase = TOOL_PHRASE[event.toolName];
    if (phrase) toolTimers.set(event.toolCallId, setTimeout(() => enqueue([phrase]), TOOL_PHRASE_AFTER_MS));
  });
  pi.on("tool_execution_end", async (event) => {
    const t = toolTimers.get(event.toolCallId);
    if (t) { clearTimeout(t); toolTimers.delete(event.toolCallId); }
  });

  pi.on("agent_settled", async (event, ctx) => {
    remember(ctx);
    clearToolTimers();
    if (event.aborted) { stopSpeech(); endConverse("conversation mode off"); resumeWake(); return; }
    if (converse) void converseListen();
    else resumeWake();                                              // after the reply is spoken (pump resumes it too)
  });

  pi.on("session_shutdown", async () => {
    converse = false; settings.wake = false; cancelWake();
    stopSpeech();
    if (rec?.child) { killChild(rec.child); }
  });

  // ---------- keys ----------
  pi.registerShortcut("alt+v", {
    description: "Dictate: start, or finish and transcribe",
    handler: async (ctx) => { remember(ctx); if (rec) finishListening(); else void startListening(); },
  });

  pi.registerShortcut("alt+s", {
    description: "Stop speaking, cancel dictation, end conversation mode",
    handler: async (ctx) => { remember(ctx); stopAll(); },
  });

  // ---------- commands ----------
  pi.registerCommand("voice", {
    description: "Voice settings: /voice alone opens the menu",
    getArgumentCompletions: (prefix) => {
      const [sub, arg = ""] = prefix.split(/\s+/, 2);
      const pick = (vals: [string, string][]) =>
        vals.filter(([v]) => v.startsWith(arg)).map(([v, d]) => ({ value: `${sub} ${v}`, label: v, description: d }));
      if (prefix.includes(" ")) {
        if (sub === "preset") return pick(presetInfo().map(([n, d]) => [n, n === settings.preset ? `${d} (current)` : d]));
        if (sub === "until") return pick(Object.entries(UNTIL));
        if (sub === "brief" || sub === "autosend" || sub === "wake") return pick([["on", ""], ["off", ""]]);
        if (sub === "speed") return pick([["default", "the voice's own speed"]]);
        return null;
      }
      return Object.entries(SUBCOMMANDS).filter(([s]) => s.startsWith(sub)).map(([s, d]) => ({ value: s, label: s, description: d }));
    },
    handler: async (args, ctx) => {
      remember(ctx);
      const [first, ...rest] = args.trim().split(/\s+/);
      const arg = rest.join(" ");
      // on/off, or a toggle with no argument
      const flag = (cur: boolean) => (arg ? ["on", "yes", "true"].includes(arg) : !cur);
      switch (first) {
        case "": await menu(ctx); break;
        case "on": setSpeak(true); break;
        case "off": setSpeak(false); break;
        case "stop": stopAll(); break;
        case "preset": setPreset(arg); break;
        case "speed": setSpeed(arg); break;
        case "name": setName(arg); break;
        case "wake": setWake(flag(settings.wake)); break;
        case "brief": setBrief(flag(settings.brief)); break;           // also in the menu
        case "autosend": setAutosend(flag(settings.autosend)); break;
        case "until": setUntil(arg); break;
        case "check": await check(); break;
        case "converse":
          if (converse) { endConverse("conversation mode off"); resumeWake(); break; }
          cancelWake(); converse = true; notify("conversation mode: speak after the beep; alt+s or \"stop listening\" to end");
          void converseListen(); break;
        default:
          notify(`unknown: /voice ${first}\n` + Object.entries(SUBCOMMANDS).map(([c, d]) => `  /voice ${c}: ${d}`).join("\n") +
            "\n/voice alone opens the menu with every setting", "warning");
      }
      setStatus();
    },
  });

  pi.registerCommand("say", {
    description: "Say TEXT in the current voice",
    handler: async (args, ctx) => { remember(ctx); if (args.trim()) enqueue(new SentenceChunker().push(args.trim() + "\n")); },
  });
}

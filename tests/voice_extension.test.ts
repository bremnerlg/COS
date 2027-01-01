// Integration tests for pi-agent/extensions/voice/index.ts: the real extension, a fake Pi (events, shortcuts,
// commands, editor) and a stub cos-voice that logs what it is asked to do. Run: node --test tests/voice_extension.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "voice-ext-"));
const log = join(home, "calls.log");
const heard = join(home, "heard.txt");

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const shortcuts = new Map<string, (ctx: any) => any>();
const commands = new Map<string, { handler: (args: string, ctx: any) => any; getArgumentCompletions?: (p: string) => any }>();
const sent: { text: string; opts?: unknown }[] = [];
let editor = "";
const notes: string[] = [];
const picks: (string | undefined)[] = [];        // what the fake menus answer, in order
const menus: string[][] = [];
let status: string | undefined;                  // the voice's part of the status bar
const ctx = {
  ui: {
    notify: (m: string) => notes.push(m), setStatus: (k: string, s?: string) => { if (k === "voice") status = s; }, setWidget: () => {},
    getEditorText: () => editor, setEditorText: (t: string) => { editor = t; },
    select: async (_t: string, options: string[]) => { menus.push(options); const p = picks.shift(); return p === undefined ? undefined : options.find((o) => o.startsWith(p)); },
    input: async () => picks.shift(),
  },
  isIdle: () => idleNow,
  model: { id: "qwen3.5-4b-uabl" },
};
let idleNow = true;
const bus = new Map<string, ((d: unknown) => void)[]>();
const pi = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  registerShortcut: (k: string, o: { handler: (ctx: any) => any }) => shortcuts.set(k, o.handler),
  registerCommand: (n: string, o: any) => commands.set(n, o),
  registerFlag: () => {}, getFlag: () => false,
  sendUserMessage: (text: string, opts?: unknown) => sent.push({ text, opts }),
  events: { on: (e: string, h: (d: unknown) => void) => bus.set(e, [...(bus.get(e) ?? []), h]),
            emit: (e: string, d: unknown) => (bus.get(e) ?? []).forEach((h) => h(d)) },
};
const emit = async (e: string, event: any = {}) => {
  let r: any;
  for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, ctx);
  return r;
};
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const said = () => calls().filter((c) => c.startsWith("say ")).map((c) => c.replace(/^say --preset \S+ -- /, ""));
const until = async (ok: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !ok(); ) { if (Date.now() - t0 > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); }
};
const reply = async (...deltas: { type: string; delta: string }[]) => {
  await emit("message_start", { message: { role: "assistant" } });
  for (const d of deltas) await emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: d });
  await emit("message_end", { message: { role: "assistant" } });
};
const text = (delta: string) => ({ type: "text_delta", delta });

before(async () => {
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const bin = join(home, ".local/bin/cos-voice");
  writeFileSync(bin, `#!/usr/bin/env bash
echo "$*" >>"${log}"
case "$1" in
  listen) if [ -e "${home}/lockedlisten" ]; then     # cos-voice's lock: one listen at a time, let go as it exits
            [ ! -e "${home}/listen.lock" ] || { echo "already listening (cos-voice finish to stop)" >&2; exit 4; }
            case "$*" in *"--wait 600"*) : >"${home}/listen.lock"
              trap 'sleep 0.3; rm -f "${home}/listen.lock"; exit 143' TERM; sleep 30 & wait; exit 0 ;; esac
          fi
          if [ -e "${home}/childlisten" ]; then sleep 30 & echo $! > "${home}/listen-child.pid"; wait; exit 0; fi
          [ -n "\${VOICE_CONTEXT:-}" ] && cp "\$VOICE_CONTEXT" "${home}/context.seen"
          [ ! -e "${home}/slowlisten" ] || sleep 1
          if [ -s "${heard}.queue" ]; then l=$(head -1 "${heard}.queue"); sed -i 1d "${heard}.queue"
            case $l in "EXIT "*) echo "cannot read the recording" >&2; exit "\${l#EXIT }";; esac; printf '%s\\n' "$l"
          else cat "${heard}"; fi ;;
  presets) printf 'robot\\tclassic\\ndalek\\tharsh\\n' ;;
  say) [ ! -e "${home}/slow" ] || sleep 5 ;;
  status) printf 'stt=whisper\nmodel=/m/ggml-base.en-q8_0.bin\nespeak=yes\n' ;;
esac
`);
  chmodSync(bin, 0o755);
  process.env.HOME = home;
  delete process.env.XDG_STATE_HOME;                 // the context file goes under the test home
  const mod = await import("../pi-agent/extensions/voice/index.ts");
  assert.deepEqual([mod.DEFAULTS.speak, mod.DEFAULTS.wake], [true, true]);   // with no saved settings, both are on
  mkdirSync(join(home, ".config/cos"), { recursive: true });                // the tests below start with both off
  writeFileSync(join(home, ".config/cos/voice.json"), JSON.stringify({ speak: false, wake: false }));
  (mod.default as unknown as (api: typeof pi) => void)(pi);
  await emit("session_start");
});

after(() => rmSync(home, { recursive: true, force: true }));

test("nothing is spoken while voice is off", async () => {
  await reply(text("Hello there. "));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(said(), []);
});

test("/voice on speaks the answer in order, describes code, skips thinking, and is saved", async () => {
  await commands.get("voice")!.handler("on", ctx);
  await reply({ type: "thinking_delta", delta: "secret plan. " }, text("Hello the"), text("re. Code:\n```c\nx;\n``"), text("`\nDone."));
  await until(() => said().length >= 4);
  assert.deepEqual(said(), ["Hello there.", "Code:", "Code block, 1 line of C.", "Done."]);
  assert.equal(JSON.parse(readFileSync(join(home, ".config/cos/voice.json"), "utf8")).speak, true);
});

test("dictation goes into the prompt box, and 'scratch that' takes it back", async () => {
  editor = "hi";
  writeFileSync(heard, "turn on the LED\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => editor !== "hi");
  assert.equal(editor, "hi turn on the LED");
  writeFileSync(heard, "Scratch that.\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => editor === "hi");
  assert.ok(calls().some((c) => c === "listen --stop pause"));
});

test("'send it' sends the prompt box plus the dictation", async () => {
  editor = "about resistors:";
  writeFileSync(heard, "what is Ohm's law, send it.\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => sent.length > 0);
  assert.deepEqual(sent[0], { text: "about resistors: what is Ohm's law", opts: undefined });
  assert.equal(editor, "");
});

test("a dictation ending in 'scratch that' is dropped with a notice; after words, 'delete that' is part of it", async () => {
  editor = "";
  writeFileSync(heard, "turn on the LED, scratch that.\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => notes.at(-1) === 'dictation dropped ("scratch that")');
  assert.equal(editor, "");
  writeFileSync(heard, "the temp file you made in /tmp, delete that.\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => editor !== "");
  assert.equal(editor, "the temp file you made in /tmp, delete that.");
  editor = "";
});

test("a typed prompt, alt+s and Esc stop the voice; with nothing playing nothing is stopped", async () => {
  const stops = () => calls().filter((c) => c === "stop").length;
  const speak = async () => { const k = said().length; await commands.get("say")!.handler("Hold on.", ctx); await until(() => said().length > k); };
  writeFileSync(join(home, "slow"), "");                           // each sentence plays until stopped
  let n = stops(); await speak(); await emit("input", { source: "interactive", text: "next question" });
  assert.equal(stops(), n + 1);
  n = stops(); await speak(); await shortcuts.get("alt+s")!(ctx); assert.equal(stops(), n + 1);
  n = stops(); await speak(); await emit("agent_settled", { aborted: true }); assert.equal(stops(), n + 1);
  rmSync(join(home, "slow"));
  n = stops(); await emit("input", { source: "interactive", text: "while quiet" }); assert.equal(stops(), n);
  n = stops(); await emit("input", { source: "extension", text: "from dictation" }); assert.equal(stops(), n);
});

test("presets complete with descriptions, and an unknown preset is refused", async () => {
  const v = commands.get("voice")!;
  assert.deepEqual(v.getArgumentCompletions!("preset da"), [{ value: "preset dalek", label: "dalek", description: "harsh" }]);
  assert.deepEqual(v.getArgumentCompletions!("pr").map((c: any) => c.value), ["preset"]);
  assert.ok(v.getArgumentCompletions!("").every((c: any) => c.description));   // every subcommand says what it does
  await v.handler("preset bogus", ctx);
  assert.match(notes.at(-1)!, /voices: robot \(current\), dalek/);
  await v.handler("preset dalek", ctx);
  await until(() => calls().some((c) => c.startsWith("say --preset dalek -- Voice set to dalek.")));
});

test("/say speaks even when replies are off; brief mode counts the rest", async () => {
  const v = commands.get("voice")!;
  await v.handler("off", ctx);
  await commands.get("say")!.handler("Beep boop.", ctx);
  await until(() => said().includes("Beep boop."));
  await v.handler("on", ctx);
  await v.handler("brief on", ctx);
  await reply(text("First part.\n\nSecond part.\n\nThird part.\n"));
  await until(() => said().some((s) => s.startsWith("Plus 2 more parts")));
  assert.ok(!said().includes("Second part."));
  await v.handler("brief off", ctx);
});

test("spoken-answer rules reach the model as one hidden message when they change, never in the system prompt", async () => {
  await emit("session_start");
  await commands.get("voice")!.handler("on", ctx);
  const r = await emit("before_agent_start", { systemPrompt: "BASE" });
  assert.equal(r.systemPrompt, undefined);
  assert.equal(r.message.display, false);
  assert.match(r.message.content, /^# Spoken replies/);
  assert.match(r.message.content, /a concrete example when one helps/);
  assert.match(r.message.content, /"see the following references" alone is not an answer/);
  assert.match(r.message.content, /say in one short sentence that you are looking it up before you\s+call the tool/);
  assert.ok(!/first paragraph is spoken/.test(r.message.content));    // the brief line belongs to brief mode only
  assert.equal(await emit("before_agent_start", { systemPrompt: "BASE" }), undefined);   // unchanged: nothing new
  await commands.get("voice")!.handler("brief on", ctx);
  assert.match((await emit("before_agent_start", { systemPrompt: "BASE" })).message.content, /first paragraph is spoken in full/);
  await emit("session_compact");                                     // after a compaction they are sent again
  assert.match((await emit("before_agent_start", { systemPrompt: "BASE" })).message.content, /first paragraph is spoken in full/);
  await commands.get("voice")!.handler("brief off", ctx);
  await commands.get("voice")!.handler("off", ctx);
  assert.match((await emit("before_agent_start", { systemPrompt: "BASE" })).message.content, /no longer apply/);
  assert.equal(await emit("before_agent_start", { systemPrompt: "BASE" }), undefined);  // voice off: said once
  await commands.get("voice")!.handler("on", ctx);
});

test("alt+s while the model is still writing silences the rest of that run", async () => {
  await commands.get("voice")!.handler("on", ctx);
  idleNow = false;
  await emit("agent_start");
  await emit("message_start", { message: { role: "assistant" } });
  await emit("message_update", { assistantMessageEvent: text("Spoken first. ") });
  await until(() => said().includes("Spoken first."));
  await shortcuts.get("alt+s")!(ctx);
  await emit("message_update", { assistantMessageEvent: text("Not this. ") });
  await emit("message_end", { message: { role: "assistant" } });
  await reply(text("Nor the next message of the same run.\n"));
  idleNow = true;
  await emit("agent_start");                                        // the next prompt speaks again
  await reply(text("Back again.\n"));
  await until(() => said().includes("Back again."));
  assert.ok(!said().includes("Not this.") && !said().includes("Nor the next message of the same run."));
});

test("typing a prompt mid-reply silences the rest of that run; the next run speaks again", async () => {
  idleNow = false;
  await emit("message_start", { message: { role: "assistant" } });
  await emit("message_update", { assistantMessageEvent: text("Diodes conduct one way, rect") });
  await emit("input", { source: "interactive", text: "thanks, enough" });
  await emit("message_update", { assistantMessageEvent: text("ification and protection. ") });
  await emit("message_end", { message: { role: "assistant" } });
  await reply(text("The rest of the old reply.\n"));                 // same run: stays silent
  idleNow = true;
  await emit("agent_start");                                         // the typed prompt's answer is a new run
  await reply(text("You are welcome.\n"));
  await until(() => said().includes("You are welcome."));
  assert.ok(!said().some((x) => x.includes("ification")));
  assert.ok(!said().includes("The rest of the old reply."));
});

test("a prompt typed mid-reply that Pi steers into the same run is answered aloud", async () => {
  await commands.get("voice")!.handler("on", ctx);
  idleNow = false;
  try {
    await emit("agent_start");
    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_update", { assistantMessageEvent: text("Capacitors store charge, and the") });
    await emit("input", { source: "interactive", text: "what about inductors?", streamingBehavior: "steer" });
    await emit("message_update", { assistantMessageEvent: text("ir energy is half C V squared. ") });
    await emit("message_end", { message: { role: "assistant" } });
    await emit("message_start", { message: { role: "user" } });     // the run's next turn starts with the prompt,
    await emit("message_end", { message: { role: "user" } });       // without another agent_start
    await reply(text("Inductors store energy in their magnetic field.\n"));
    await until(() => said().includes("Inductors store energy in their magnetic field."));
    assert.ok(!said().some((x) => x.includes("half C V squared")));
  } finally { idleNow = true; }
});

test("interrupting a spoken reply by dictating silences the rest of the run", async () => {
  await commands.get("voice")!.handler("on", ctx);
  idleNow = false;
  await emit("agent_start");
  await emit("message_start", { message: { role: "assistant" } });
  await emit("message_update", { assistantMessageEvent: text("The answer starts here. ") });
  await until(() => said().includes("The answer starts here."));
  editor = "";
  writeFileSync(heard, "wait, tell me more, send it.\n");
  await shortcuts.get("alt+v")!(ctx);                                // interrupt: he must not talk over it
  await until(() => sent.some((s) => s.text === "wait, tell me more"));
  await emit("message_update", { assistantMessageEvent: text("More of the old answer. ") });
  await emit("message_end", { message: { role: "assistant" } });
  await reply(text("Even more of the old answer.\n"));               // same run: stays silent
  idleNow = true;
  await emit("agent_start");
  await reply(text("Here is more, as asked.\n"));                    // the answer to the dictation: spoken
  await until(() => said().includes("Here is more, as asked."));
  assert.ok(!said().includes("More of the old answer.") && !said().includes("Even more of the old answer."));
  assert.ok(!said().includes("ification"));
});

test("conversation mode listens, sends, and ends on 'stop listening'", async () => {
  const n = sent.length;
  writeFileSync(heard, "what time is it\n");
  await commands.get("voice")!.handler("converse", ctx);
  await until(() => sent.length > n);
  assert.equal(sent.at(-1)!.text, "what time is it");
  writeFileSync(heard, "stop listening\n");
  await emit("agent_settled", { aborted: false });
  await until(() => notes.at(-1) === "conversation mode off");
  assert.ok(calls().some((c) => c === "listen --stop pause --wait 20"));
});

test("conversation mode listens again after a turn another extension answered (no model turn, no agent_settled)", async () => {
  const n = sent.length;
  writeFileSync(heard, "louder\n");
  await commands.get("voice")!.handler("converse", ctx);
  await until(() => sent.length > n);
  const listens = calls().filter((c) => c === "listen --stop pause --wait 20").length;
  writeFileSync(heard, "stop listening\n");
  pi.events.emit("cos:say", "Volume set.");
  await until(() => notes.at(-1) === "conversation mode off");
  assert.ok(calls().filter((c) => c === "listen --stop pause --wait 20").length > listens);
});

test("what ends dictation (/voice until) is a saved setting passed to the engine", async () => {
  await commands.get("voice")!.handler("until phrase", ctx);
  assert.equal(JSON.parse(readFileSync(join(home, ".config/cos/voice.json"), "utf8")).stop, "phrase");
  editor = "";
  writeFileSync(heard, "check the wiring, stop listening.\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => editor !== "");
  assert.equal(editor, "check the wiring");                       // kept, not sent
  assert.ok(calls().some((c) => c === "listen --stop phrase"));
  await commands.get("voice")!.handler("until sometimes", ctx);
  assert.match(notes.at(-1)!, /dictation ends at a stop phrase/);
  await commands.get("voice")!.handler("until pause", ctx);
});

test("/voice alone opens the Voice settings page of Options; each change there is saved as the default", async () => {
  const v = commands.get("voice")!;
  const saved = () => JSON.parse(readFileSync(join(home, ".config/cos/voice.json"), "utf8"));
  const offers: any[] = [], opened: any[] = [];
  pi.events.on("cos:options-page", (d) => offers.push(d));
  pi.events.on("cos:options-open", (d) => opened.push(d));
  await emit("session_start", {});
  await v.handler("", ctx);
  assert.equal(opened.at(-1).id, "voice.settings");
  const page = offers.find((o) => o.id === "voice.settings").page(ctx);
  const row = (label: string) => page.rows().find((r: any) => r.label === label);
  assert.ok(["on", "off"].includes(row("Spoken replies").value));
  assert.equal(row("Wake word").value, "off");
  row("Long replies").cycle(1);                                          // a toggle changes in place
  picks.push("200");
  await row("Speed").run();                                              // a value is asked for
  row("Dictated words").cycle(1);
  assert.equal(saved().brief, true); assert.equal(saved().speed, 200); assert.equal(saved().autosend, !false);
  assert.equal(row("Speed").value, "200 words a minute");
  await v.handler("brief", ctx); assert.equal(saved().brief, false);       // typed shortcuts still work: toggle
  await v.handler("autosend off", ctx); assert.equal(saved().autosend, false);
  await v.handler("speed", ctx); assert.match(notes.at(-1)!, /speed: 200 words a minute/);   // no argument: show
  await v.handler("speed default", ctx); assert.match(notes.at(-1)!, /the voice's own/);
  for (const gone of ["mute", "unmute", "test", "status"]) {
    await v.handler(gone, ctx); assert.match(notes.at(-1)!, new RegExp(`unknown: /voice ${gone}`));
  }
  assert.deepEqual(Object.keys(Object.fromEntries((v.getArgumentCompletions!("") as any[]).map((c) => [c.value, 1]))),
    ["on", "off", "stop", "preset", "speed", "name", "wake", "converse", "check"]);
});

test("the wake word is the name of the model in use; /voice name renames that model", async () => {
  const v = commands.get("voice")!;
  await v.handler("name", ctx); assert.equal(notes.at(-1), "the assistant is called Skynet");     // the shipped name
  await v.handler("name Sky<net>", ctx); assert.match(notes.at(-1)!, /letters, digits/);
  await v.handler("name Mother", ctx); assert.match(notes.at(-1)!, /called Mother/);
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".config/cos/agent.json"), "utf8")).names, { "qwen3.5-4b-uabl": "Mother" });
  await v.handler("name Skynet", ctx);
});

test("with the wake word on, only phrases that call the assistant by name are sent", async () => {
  const v = commands.get("voice")!;
  const before = sent.length;
  writeFileSync(heard, "");
  writeFileSync(heard + ".queue", "the weather is nice today\nSkynet, what time is it?\n");
  await v.handler("wake on", ctx);
  await until(() => sent.length > before);
  assert.deepEqual(sent.slice(before).map((x) => x.text), ["what time is it?"]);
  assert.ok(calls().includes("listen --stop pause --wait 600 --max 600"));    // one recording lasts the whole wait
  assert.match(readFileSync(join(home, "context.seen"), "utf8"), /^Skynet, Sky Net\. /);   // whisper is primed with the name
  // the name alone: a beep, then the request is dictated and sent
  writeFileSync(heard + ".queue", "Hey Skynet.\nRead the log\n");
  await emit("agent_settled", { aborted: false });
  await until(() => sent.length > before + 1);
  assert.equal(sent.at(-1)!.text, "Read the log");
  assert.ok(calls().includes("beep start"));
  await v.handler("wake off", ctx); assert.equal(notes.at(-1), "wake word off");
  writeFileSync(heard, "");
});

test("the status bar shows the wake word listening, and it listens again after a reply", async () => {
  const v = commands.get("voice")!;
  writeFileSync(heard, ""); writeFileSync(heard + ".queue", ""); writeFileSync(join(home, "slowlisten"), "");
  await v.handler("wake on", ctx);
  await until(() => status?.startsWith('👂 say "Skynet"') === true);
  idleNow = false; await emit("agent_start");
  await reply(text("Done. "));
  idleNow = true; await emit("agent_settled", { aborted: false });
  const n = calls().filter((c) => c.startsWith("listen")).length;
  await until(() => calls().filter((c) => c.startsWith("listen")).length > n);
  assert.match(status ?? "", /^👂 say "Skynet"/);
  idleNow = false; await emit("agent_start"); idleNow = true;
  await emit("session_compact");                                       // listening resumes after a compaction too
  const m = calls().filter((c) => c.startsWith("listen")).length;
  await until(() => calls().filter((c) => c.startsWith("listen")).length > m);
  await v.handler("wake off", ctx);
  rmSync(join(home, "slowlisten"));
});

test("alt+s stopping a spoken reply resumes wake listening", async () => {
  const v = commands.get("voice")!;
  await v.handler("on", ctx);
  await v.handler("wake on", ctx);
  writeFileSync(heard, "");
  writeFileSync(join(home, "slow"), "");                              // the sentence plays until stopped
  writeFileSync(join(home, "slowlisten"), "");
  idleNow = false;
  await emit("agent_start");
  const spoken = said().length;
  await emit("message_start", { message: { role: "assistant" } });
  await emit("message_update", { assistantMessageEvent: text("Hold on. ") });
  await until(() => said().length > spoken);
  idleNow = true;
  await emit("message_end", { message: { role: "assistant" } });
  await emit("agent_settled", { aborted: false });                   // wake's timer fires while speech still plays
  await new Promise((r) => setTimeout(r, 500));
  const before = calls().filter((c) => c.startsWith("listen")).length;
  await shortcuts.get("alt+s")!(ctx);                                // stopping speech must bring wake back
  await until(() => calls().filter((c) => c.startsWith("listen")).length > before, 2500);
  assert.match(status ?? "", /^👂 say "Skynet"/);
  await v.handler("wake off", ctx);
  rmSync(join(home, "slow"));
  rmSync(join(home, "slowlisten"));
});

test("cancelling wake kills the recorder's child processes too", async () => {
  const v = commands.get("voice")!;
  writeFileSync(heard, "");
  writeFileSync(join(home, "childlisten"), "");
  rmSync(join(home, "listen-child.pid"), { force: true });
  await v.handler("wake on", ctx);
  await until(() => existsSync(join(home, "listen-child.pid")));
  const pid = Number(readFileSync(join(home, "listen-child.pid"), "utf8").trim());
  await v.handler("wake off", ctx);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 2500);
  rmSync(join(home, "childlisten"));
  rmSync(join(home, "listen-child.pid"), { force: true });
});

test("alt+v while the wake word listens waits for that recording to end, so the dictation is not refused", async () => {
  const v = commands.get("voice")!;
  const lock = join(home, "listen.lock");
  writeFileSync(heard, "dim the lights\n"); writeFileSync(heard + ".queue", "");
  writeFileSync(join(home, "lockedlisten"), "");
  editor = "";
  try {
    await v.handler("wake on", ctx);
    await until(() => existsSync(lock));                              // the wake recording holds the lock
    await shortcuts.get("alt+v")!(ctx);
    await until(() => editor !== "" || notes.some((n) => n.startsWith("already listening")));
    assert.equal(editor, "dim the lights");
  } finally {
    await v.handler("wake off", ctx);
    await until(() => !existsSync(lock));
    rmSync(join(home, "lockedlisten"));
    writeFileSync(heard, ""); editor = "";
  }
});

test("a failed wake recording is tried again; a missing recognizer turns the wake word off", async () => {
  const v = commands.get("voice")!;
  const before = sent.length;
  writeFileSync(heard, "");
  writeFileSync(heard + ".queue", "EXIT 1\nSkynet, are you there?\n");
  await v.handler("wake on", ctx);
  await until(() => sent.length > before, 8000);                     // after the 5 s pause
  assert.equal(sent.at(-1)!.text, "are you there?");
  assert.ok(!notes.some((n) => n.startsWith("wake word off:")));
  writeFileSync(heard + ".queue", "EXIT 2\n");
  await emit("agent_settled", { aborted: false });
  await until(() => notes.at(-1)!.startsWith("wake word off:"));
  assert.equal(notes.at(-1), "wake word off: cannot read the recording");
  writeFileSync(heard + ".queue", "Skynet, hello\n");
  const n = sent.length;
  await emit("agent_settled", { aborted: false });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(sent.length, n);                                       // off: nothing more is heard
  writeFileSync(heard + ".queue", "");
});

test("cos-chat's COS (COS_VOICE_OFF) neither speaks nor listens, though RPC mode has a UI", async () => {
  const v = commands.get("voice")!;
  await v.handler("on", ctx);
  process.env.COS_VOICE_OFF = "1";
  await emit("session_start");
  const spoken = said().length, heard = calls().filter((c) => c.startsWith("listen")).length;
  await v.handler("wake on", ctx);
  await reply(text("Paris is the capital.\n"));
  await emit("agent_settled", { aborted: false });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(said().length, spoken);
  assert.equal(calls().filter((c) => c.startsWith("listen")).length, heard);
  await v.handler("wake off", ctx);
  delete process.env.COS_VOICE_OFF;
  await emit("session_start");
});

test("a run without a UI (json or print mode) never listens for the wake word", async () => {
  const v = commands.get("voice")!;
  (ctx as any).hasUI = false;
  await emit("session_start");
  const n = calls().filter((c) => c.startsWith("listen")).length;
  await v.handler("wake on", ctx);
  await emit("agent_settled", { aborted: false });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(calls().filter((c) => c.startsWith("listen")).length, n);
  await v.handler("wake off", ctx);
  (ctx as any).hasUI = true;
  await emit("session_start");
});

test("/voice stop stops the voice like alt+s", async () => {
  writeFileSync(join(home, "slow"), "");
  const k = said().length; await commands.get("say")!.handler("Hold on.", ctx); await until(() => said().length > k);
  const n = calls().filter((c) => c === "stop").length;
  await commands.get("voice")!.handler("stop", ctx);
  assert.equal(calls().filter((c) => c === "stop").length, n + 1);
  rmSync(join(home, "slow"));
});

test("dictation is primed with the conversation on screen, without thinking or tool calls", async () => {
  await emit("input", { text: "How does the Michaelis-Menten model work?", source: "interactive" });
  await emit("message_end", { message: { role: "assistant", content: [
    { type: "thinking", thinking: "private chain of thought" },
    { type: "text", text: "It relates the reaction rate to the substrate concentration." },
    { type: "toolCall", name: "lookup", arguments: {} },
  ] } });
  editor = "and what is Km";
  writeFileSync(heard, "for the enzyme\n");
  await shortcuts.get("alt+v")!(ctx);
  await until(() => editor.endsWith("for the enzyme"));
  const seen = readFileSync(join(home, "context.seen"), "utf8");
  assert.match(seen, /Michaelis-Menten model/);
  assert.match(seen, /substrate concentration/);
  assert.match(seen, /and what is Km$/);
  assert.doesNotMatch(seen, /private chain|lookup/);
  assert.ok(existsSync(join(home, ".local/state/cos-voice/context.txt")));
});

test("a line another extension asks to say is spoken while replies are spoken, and only then", async () => {
  await commands.get("voice")!.handler("on", ctx);
  const k = said().length;
  pi.events.emit("cos:say", "Volume set.");
  await until(() => said().length > k);
  assert.equal(said().at(-1), "Volume set.");
  await commands.get("voice")!.handler("off", ctx);
  const n = said().length;
  pi.events.emit("cos:say", "Not this.");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(said().length, n);
});

test("a run without a UI (cos -p, the COS panel) does not speak its reply, which would be cut off when it exits", async () => {
  const v = commands.get("voice")!;
  await v.handler("on", ctx);
  (ctx as any).hasUI = false;
  await emit("session_start");
  const n = said().length;
  await reply(text("Paris is the capital.\n"));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(said().length, n);
  (ctx as any).hasUI = true;
  await emit("session_start");
  await reply(text("Spoken again.\n"));
  await until(() => said().length > n);
  assert.equal(said().at(-1), "Spoken again.");
  await v.handler("off", ctx);
});

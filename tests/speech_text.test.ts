// Unit tests for pi-agent/extensions/voice/speech-text.ts. Run: node --test tests/speech_text.test.ts
// (tests/test_voice.sh runs this file as part of tests/run.sh when node is installed.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConversationContext, SentenceChunker, describeCode, messageText, speakable, splitSentences, spokenCommand, addressed } from "../pi-agent/extensions/voice/speech-text.ts";

/** feed text in small random-ish pieces, like a token stream */
function stream(text: string, opts = {}, step = 3): string[] {
  const c = new SentenceChunker(opts);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += step) out.push(...c.push(text.slice(i, i + step)));
  out.push(...c.flush());
  return out;
}

test("sentences come out as soon as they end, across delta boundaries", () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push("Hello the"), []);
  assert.deepEqual(c.push("re. How are"), ["Hello there."]);
  assert.deepEqual(c.push(" you? Fine"), ["How are you?"]);
  assert.deepEqual(c.flush(), ["Fine"]);
});

test("abbreviations, decimals and initials do not end a sentence", () => {
  assert.deepEqual(splitSentences("Use e.g. a 3.3 V rail. Next").done, ["Use e.g. a 3.3 V rail."]);
  assert.deepEqual(splitSentences("Made in the U.S. by hand. Ok").done, ["Made in the U.S. by hand."]);
});

test("code blocks are described, never read", () => {
  const out = stream("Here is the function:\n```c\nint add(int a, int b) {\n  return a + b;\n}\n```\nDone.\n");
  assert.deepEqual(out, ["Here is the function:", "Code block, 3 lines of C.", "Done."]);
  assert.equal(describeCode("", 1), "Code block, 1 line.");
  assert.equal(describeCode("riscv", 2), "Code block, 2 lines of RISC-V assembly.");
});

test("an unclosed code block at the end is still described", () => {
  assert.deepEqual(stream("```py\nprint(1)\nprint(2)"), ["Code block, 2 lines of Python."]);
});

test("tables become a row count", () => {
  const out = stream("| pin | use |\n|---|---|\n| 4 | LED |\n| 5 | button |\nThat is all.\n");
  assert.deepEqual(out, ["Table with 2 rows.", "That is all."]);
});

test("markdown is stripped: headings, bullets, emphasis, links, inline code", () => {
  assert.equal(speakable("## Wiring"), "Wiring");
  assert.equal(speakable("- **Bold** and _italic_ with `malloc`"), "Bold and italic with malloc");
  assert.equal(speakable("See [the datasheet](https://example.com/ds.pdf) or https://x.y/z"), "See the datasheet or a link");
  assert.equal(speakable("1. first step"), "first step");
  assert.equal(speakable("✅ done 🎉"), "done");
});

test("units, symbols and hex are read out", () => {
  assert.equal(speakable("A 10 kΩ pull-up at 3.3V draws 330 µA"), "A 10 kilohms pull-up at 3.3 volts draws 330 microamps");
  assert.equal(speakable("100nF ≈ 0.1 µF, ±5%"), "100 nanofarads about 0.1 microfarads, plus or minus 5 percent");
  assert.equal(speakable("GPIO base 0x3FF44000"), "GPIO base hex 3 F F 4 4 0 0 0");
  assert.equal(speakable("addr 0x123456789AB"), "addr a long hex number");
  assert.equal(speakable("16 MHz clock, 25 °C"), "16 megahertz clock, 25 degrees C");
  // a unit letter inside a word is left alone
  assert.equal(speakable("2 Vectors"), "2 Vectors");
  // an all-capitals assistant name is read as a word; other capitals are left alone
  assert.equal(speakable("AM is ready", "AM"), "am is ready");
  assert.equal(speakable("Hello AM, it is 9 AM", "AM"), "Hello am, it is 9 am");
  assert.equal(speakable("AM is ready"), "AM is ready");
  assert.equal(speakable("Skynet is ready", "Skynet"), "Skynet is ready");
  assert.deepEqual(stream("HAL here. ", { name: "HAL" }), ["hal here."]);
});

test("brief mode speaks the first paragraph, then counts the rest", () => {
  const text = "# Answer\nUse a pull-up. It keeps the pin high.\n\nSecond paragraph here.\n\n```c\nx;\n```\n\nLast words.\n";
  assert.deepEqual(stream(text, { brief: true }),
    ["Answer", "Use a pull-up.", "It keeps the pin high.", "Plus 3 more parts; see the screen."]);
  assert.deepEqual(stream("Only one paragraph.", { brief: true }), ["Only one paragraph."]);
});

test("a chunker is reusable after flush", () => {
  const c = new SentenceChunker({ brief: true });
  c.push("One.\n\nTwo.\n"); c.flush();
  assert.deepEqual(c.push("Three. "), ["Three."]);
});

test("spoken commands at the end of a transcript", () => {
  assert.deepEqual(spokenCommand("What is a MOSFET, send it."), { text: "What is a MOSFET", action: "send" });
  assert.deepEqual(spokenCommand("Scratch that."), { text: "", action: "clear" });
  assert.deepEqual(spokenCommand("Stop listening!"), { text: "", action: "stop" });
  assert.deepEqual(spokenCommand("Goodbye."), { text: "", action: "stop" });
  assert.deepEqual(spokenCommand("Check the ADC wiring, and stop listening."), { text: "Check the ADC wiring, and", action: "stop" });
  assert.deepEqual(spokenCommand("Check the wiring. Stop conversation"), { text: "Check the wiring", action: "stop" });
  assert.deepEqual(spokenCommand("we stop listening to noise here"), { text: "we stop listening to noise here", action: null });
  assert.deepEqual(spokenCommand("explain the sending side"), { text: "explain the sending side", action: null });
  assert.deepEqual(spokenCommand("AM"), { text: "AM", action: null });
});

test("'clear that' and 'delete that' take the last dictation back only on their own; after words they are the request", () => {
  assert.deepEqual(spokenCommand("Delete that."), { text: "", action: "clear" });
  assert.deepEqual(spokenCommand("clear that"), { text: "", action: "clear" });
  assert.deepEqual(spokenCommand("Turn on the LED, scratch that."), { text: "", action: "drop" });
  assert.deepEqual(spokenCommand("The temp file you made in /tmp, delete that."),
    { text: "The temp file you made in /tmp, delete that.", action: null });
  assert.deepEqual(spokenCommand("That old log, clear that"), { text: "That old log, clear that", action: null });
});

test("a name is heard however whisper spells it, and only where it calls the assistant", () => {
  const c3p0 = ["C3P0", "Seethreepeeoh", "Protocol", "C-3PO", "Threepio"], skynet = ["Skynet", "Sky Net"];
  const wallE = ["WALL-E", "Wall-E", "Wally", "Walle"], cos = ["COS", "C.O.S.", "Central Operating System"];
  // letters and digits said by their names; a zero said like the letter O
  assert.equal(addressed("C-3PO, what time is it?", c3p0), "what time is it?");
  assert.equal(addressed("See Threepio, read the log.", c3p0), "read the log.");
  assert.equal(addressed("C three P O, open the file", c3p0), "open the file");
  assert.equal(addressed("Open the file, C three P O.", c3p0), "Open the file.");
  assert.equal(addressed("Seethreepeeoh, stop.", c3p0), "stop.");
  assert.equal(addressed("Protocol, translate this.", c3p0), "translate this.");
  assert.equal(addressed("C3PO.", c3p0), "");
  // a long name may be misheard by a sound; said twice, or echoed with another form, it counts once
  assert.equal(addressed("Skylit, what time is it?", skynet), "what time is it?");
  assert.equal(addressed("Skynet, Skynet, are you there?", skynet), "are you there?");
  assert.equal(addressed("Skynet, Sky Net.", skynet), "");
  assert.equal(addressed("Skynet—what time is it?", skynet), "what time is it?");
  assert.equal(addressed("Okay so um Skynet what is it", skynet), "what is it");
  assert.equal(addressed("Hayskynet, open the log.", skynet), "open the log.");
  assert.equal(addressed("Kskynet, open the log.", skynet), "open the log.");
  assert.equal(addressed("Highway to the danger zone", skynet), null);
  assert.equal(addressed("Wally, play the news.", wallE), "play the news.");
  assert.equal(addressed("Wall E, hello", wallE), "hello");
  // a short name must sound the same: words that are merely close do not wake it
  assert.equal(addressed("Koss, hello", cos), "hello");
  assert.equal(addressed("C.O.S. hello", cos), "hello");
  for (const t of ["Because it is late", "Kiss me goodnight", "Cause I said so"]) assert.equal(addressed(t, cos), null);
  for (const t of ["The wall is tall", "Kindet, what time is it?", "Thank you.", "", "Skynet's offline now"])
    assert.equal(addressed(t, [...wallE, ...skynet]), null);
});

test("an all-capitals name is read as a word, or letter by letter when it has digits", () => {
  assert.equal(speakable("I am C3P0, human-cyborg relations.", "C3P0"), "I am C three P oh, human-cyborg relations.");
  assert.equal(speakable("COS here.", "COS"), "cos here.");
});

test("a phrase is addressed to the assistant when its name opens or closes it", () => {
  assert.equal(addressed("Skynet, what time is it?", "Skynet"), "what time is it?");
  assert.equal(addressed("Hey Skynet. Open the pod bay doors.", "Skynet"), "Open the pod bay doors.");
  assert.equal(addressed("Okay, sky net, read the log", "Skynet"), "read the log");
  assert.equal(addressed("What time is it, Skynet?", "Skynet"), "What time is it?");
  assert.equal(addressed("What is the weather like? Skynet.", "Skynet"), "What is the weather like?");
  assert.equal(addressed("Central Operating System, what time is it?", "Central Operating System"), "what time is it?");
  assert.equal(addressed("Skynet.", "Skynet"), "");
  assert.equal(addressed("hey skynet", "Skynet"), "");
  assert.equal(addressed("I watched a film about Skynet yesterday", "Skynet"), null);
  assert.equal(addressed("What time is it?", "Skynet"), null);
  assert.equal(addressed("Deep thought, compute the answer", "Deep Thought"), "compute the answer");
  assert.equal(addressed("anything", ""), null);
});

test("<think> blocks in the answer text are never spoken, even split across deltas", () => {
  assert.deepEqual(stream("<think>Let me plan. Step one.</think>The answer is 42. Done.", {}, 2), ["The answer is 42.", "Done."]);
  assert.deepEqual(stream("Before. <thi" + "nk>hidden.</th" + "ink> After.", {}, 5), ["Before.", "After."]);
});

test("a lone </think> discards the reasoning that came before it", () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push("hmm the user wants"), []);
  assert.deepEqual(c.push(" a sum</think>\n\nIt is 7. "), ["It is 7."]);
  assert.deepEqual(c.flush(), []);
});

test("text that only looks like a tag is kept", () => {
  assert.deepEqual(stream("Use a < b. It ends with <thi", {}, 1), ["Use a b.", "It ends with thi"]);
});

test("a long line streamed one character at a time matches whole-text chunking", () => {
  const text = "Use e.g. a 3.3 V rail. " + "no terminator here ".repeat(80) + "Finally done! Next one?";
  const whole = new SentenceChunker();
  const expected = [...whole.push(text), ...whole.flush()];
  const c = new SentenceChunker();
  const got: string[] = [];
  for (const ch of text) got.push(...c.push(ch));
  got.push(...c.flush());
  assert.deepEqual(got, expected);
  assert.ok(got.some((s) => s.endsWith("Finally done!")));
});

test("list numbers are not sentences of their own", () => {
  assert.deepEqual(stream("1. Astable mode makes a square wave. 2. Monostable mode makes one pulse.\n", {}, 2),
    ["Astable mode makes a square wave.", "Monostable mode makes one pulse."]);
  assert.deepEqual(splitSentences("b) second. ").done, ["b) second."]);
});

test("messageText keeps only the visible text of a message", () => {
  assert.equal(messageText("plain"), "plain");
  assert.equal(messageText([{ type: "thinking", thinking: "x" }, { type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(messageText(undefined), "");
});

test("ConversationContext keeps the most recent text, plus the prompt box", () => {
  const c = new ConversationContext(20);
  c.add("first message here"); c.add("   "); c.add("second");
  assert.equal(c.with(), " message here\nsecond");
  assert.equal(c.with("box"), "sage here\nsecond\nbox");
  assert.equal(new ConversationContext().with(), "");
});

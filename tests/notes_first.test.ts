// Tests for pi-agent/extensions/notes-first.ts: hidden instruction notes go before the question they came with, and a
// reply that recites them instead of answering, or says nothing but the form of address ("Sir."), is sent back once.
// Run: node --test tests/notes_first.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

const { LABEL, addressWords, echoOf, notesFirst, saysNothing, withoutEcho, withoutIdleAnswer, default: register } = await import("../pi-agent/extensions/notes-first.ts");

/** the extension in a fake Pi: its handlers by event, run in registration order */
function load(system = "") {
  const handlers = new Map<string, any[]>();
  register({ on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]) } as any);
  const emit = async (e: string, event: any = {}) => {
    let r: any;
    for (const h of handlers.get(e) ?? []) r = await h({ type: e, ...event }, { getSystemPrompt: () => system });
    return r;
  };
  // Pi's settle context: the stored conversation is contextMessages (llmMessages has notes as user messages)
  return { emit, settle: (messages: any[]) => emit("agent_before_settle", { outcome: "completed", entries: [],
    context: { contextMessages: messages, llmMessages: [], contextEntries: [], pendingMessages: [], canContinue: true } }) };
}

const user = (t: string) => ({ role: "user", content: [{ type: "text", text: t }] });
const reply = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });
const note = (type: string, t: string) => ({ role: "custom", customType: type, content: t });
const texts = (ms: any[]) => ms.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p: any) => p.text).join("|")));

test("the question is the last thing the model reads: notes move before it, labelled", () => {
  const out = notesFirst([user("How do I make bread?"), note("cartridge-doctrine", "Doctrine."), note("voice-rules", "# Spoken replies")]);
  assert.deepEqual(out.map((m: any) => m.role), ["custom", "custom", "user"]);
  assert.deepEqual(texts(out), [`${LABEL}\nDoctrine.`, `${LABEL}\n# Spoken replies`, "How do I make bread?"]);
});

test("earlier turns keep their order, and the same history always gives the same messages (cached prefix)", () => {
  const history = [user("q1"), note("voice-rules", "rules"), reply("a1"), user("q2"), note("cartridge-doctrine", "doc")];
  const out = notesFirst(history);
  assert.deepEqual(texts(out), [`${LABEL}\nrules`, "q1", "a1", `${LABEL}\ndoc`, "q2"]);
  assert.deepEqual(notesFirst(history), out);
  assert.deepEqual(texts(notesFirst(history.slice(0, 3))), texts(out).slice(0, 3));   // a longer history extends it
});

test("other custom messages and notes not following a question stay where they are", () => {
  const gate = { role: "custom", customType: "lookup-gate", content: "gate" };
  const out = notesFirst([reply("a"), note("voice-rules", "rules"), user("q"), gate]);
  assert.deepEqual(texts(out), ["a", `${LABEL}\nrules`, "q", "gate"]);
});

test("training-rules notes an older conversation holds are left out (the system prompt has the rules)", () => {
  const out = notesFirst([user("q1"), note("training-rules", "old rules"), reply("a1"),
    user("q2"), note("training-rules", "new rules")]);
  assert.deepEqual(texts(out), ["q1", "a1", "q2"]);
});

test("a request with no notes is left alone", async () => {
  const { emit } = load();
  assert.equal(await emit("context", { messages: [user("q"), reply("a")] }), undefined);
  const r = await emit("context", { messages: [user("q"), note("voice-rules", "rules")] });
  assert.deepEqual(r.messages.map((m: any) => m.role), ["custom", "user"]);
});

const DOCTRINE = "[Mode: quick: a fast, accurate answer with sources the person can open]\n1. Look up what you state as fact: " +
  "web_search when it is in your tools (current events, anything recent), otherwise lookup with the question rewritten.";

test("echoOf finds instruction text a reply recites, but not words the person or a tool wrote", () => {
  assert.equal(echoOf("Paris is the capital of France.", [DOCTRINE], []), "");
  assert.equal(echoOf("Look up what you state as fact: web_search when it is in your tools.", [DOCTRINE], []),
    "look up what you state as fact web");
  assert.equal(echoOf("Look up what you state as fact: web_search when it is in your tools.", [DOCTRINE],
    ["Is this right: look up what you state as fact: web_search when it is in your tools?"]), "");
  assert.match(echoOf("[Mode: quick] Paris.", [DOCTRINE], []), /^\[Mode: quick\]/);
  assert.match(echoOf("(Reminder: address Bremner as Sir)", [], []), /^\(Reminder/);
});

const RULES = "<user_rules>\n4. Start and end every reply by addressing Bremner as Sir; the last line is: Sir. Sources and references " +
  "come before it, and an ANSWER: line just before that last line.\n</user_rules>";
// a reply seen in the live test: the answer, then the user's formatting rule copied after the closing "Sir."
const TAIL = "The capital of Australia is Canberra, chosen in 1908 as a compromise between Sydney and Melbourne.\n\n" +
  "ANSWER: Canberra\n\nSir. Sources and references come before it, and an ANSWER: line just before that last line.";

test("withoutEcho takes out the sentences that recite instructions and keeps the answer", () => {
  assert.equal(withoutEcho(TAIL, [RULES], []),
    "The capital of Australia is Canberra, chosen in 1908 as a compromise between Sydney and Melbourne.\n\nANSWER: Canberra\n\nSir.");
  const clean = "Paris is the capital of France [1].\n\nANSWER: Paris\n\nSir.";
  assert.equal(withoutEcho(clean, [RULES], []), clean);
  assert.equal(withoutEcho(TAIL, [RULES], ["sources and references come before it, and an answer: line just before that last line"]), TAIL);
  const only = "Sources and references come before it, and an ANSWER: line just before that last line.";
  assert.equal(withoutEcho(only, [RULES], []), only);                     // nothing would be left: the guard's turn
});

test("a finished reply is stored without the instructions it recited, so later replies cannot copy them", async () => {
  const { emit } = load(RULES);
  await emit("before_agent_start", { messageType: "user", prompt: "what is the capital of Australia?" });
  await emit("message_start", { message: user("what is the capital of Australia?") });
  const r = await emit("message_end", { message: { ...reply(TAIL), stopReason: "stop" } });
  assert.equal(r.message.role, "assistant");
  assert.equal(r.message.stopReason, "stop");
  assert.ok(r.message.content[0].text.endsWith("ANSWER: Canberra\n\nSir."));
  assert.equal(await emit("message_end", { message: reply("Paris is the capital of France.") }), undefined);
  // a question about the assistant may quote its rules
  await emit("message_start", { message: user("what are your rules?") });
  assert.equal(await emit("message_end", { message: reply(TAIL) }), undefined);
  // a request with "you" in it is not a question about the assistant
  await emit("message_start", { message: user("can you tell me the capital of Australia?") });
  assert.ok((await emit("message_end", { message: reply(TAIL) })).message.content[0].text.endsWith("ANSWER: Canberra\n\nSir."));
});

test("a reply that recites a note instead of answering is sent back once, with the person's message", async () => {
  const { emit, settle } = load("You work on this computer through the tools you are given; each tool's description says when to use it.");
  await emit("before_agent_start", { messageType: "user", prompt: "who wrote Hamlet?" });
  const history = [user("who wrote Hamlet?"), note("cartridge-doctrine", DOCTRINE),
    reply("1. Look up what you state as fact: web_search when it is in your tools (current events, anything recent).")];
  const r = await settle(history);
  assert.equal(r.continue, true);
  assert.equal(r.entries[0].customType, "echo-gate");
  assert.equal(r.entries[0].display, false);
  assert.match(r.entries[0].content, /Answer the user's message itself now.*"who wrote Hamlet\?"/s);
  assert.equal(await settle(history), undefined);                                             // once per prompt
  // the system prompt counts as instructions too
  await emit("before_agent_start", { messageType: "user", prompt: "hi" });
  assert.equal((await settle([user("hi"), reply("You work on this computer through the tools you are given, Sir.")]))?.continue, true);
});

test("a reminder appended to the person's message is not taken for their words", async () => {
  const { emit, settle } = load();
  const rule = "Include the specific formula or equation relevant to the topic.";
  await emit("before_agent_start", { messageType: "user", prompt: "go on" });
  await emit("message_start", { message: user("go on") });
  // the context the settle check sees: the message with the reminders the context hooks appended
  const r = await settle([user(`go on\n\n(Training rules: ${rule})`), note("cartridge-doctrine", DOCTRINE),
    reply(`The rules say to include the specific formula or equation relevant to the topic.`)]);
  assert.equal(r?.continue, undefined, "the rule is not in the system prompt or a note here");
  const { emit: emit2, settle: settle2 } = load(`<training_rules>\n- ${rule}\n</training_rules>`);
  await emit2("before_agent_start", { messageType: "user", prompt: "go on" });
  await emit2("message_start", { message: user("go on") });
  const r2 = await settle2([user(`go on\n\n(Training rules: ${rule})`),
    reply(`The rules say to include the specific formula or equation relevant to the topic.`)]);
  assert.equal(r2?.continue, true);
});

test("a note the settle check no longer sees as a note (sent earlier, converted) still counts as instructions", async () => {
  const { emit, settle } = load();
  await emit("before_agent_start", { messageType: "user", prompt: "who wrote Hamlet?" });
  await emit("message_start", { message: user("who wrote Hamlet?") });
  await emit("context", { messages: [user("who wrote Hamlet?"), note("cartridge-doctrine", DOCTRINE)] });
  await emit("message_start", { message: user("go on") });
  // the conversation as the settle check may see it: the note turned into a labelled user message, or gone
  const echo = reply("I should look up what I state as fact: web_search when it is in your tools.");
  const r = await settle([user("who wrote Hamlet?"), reply("Shakespeare."), user("go on"), echo]);
  assert.equal(r?.continue, true);
  assert.match(r.entries[0].content, /"go on"/);
});

test("an answer, a question about the assistant, and a prompt typed meanwhile are judged on their own", async () => {
  const { emit, settle } = load();
  await emit("before_agent_start", { messageType: "user", prompt: "who wrote Hamlet?" });
  assert.equal(await settle([user("who wrote Hamlet?"), note("cartridge-doctrine", DOCTRINE), reply("William Shakespeare [1].")]), undefined);
  await emit("before_agent_start", { messageType: "user", prompt: "what mode are you in and what are its rules?" });
  assert.equal(await settle([user("what mode are you in and what are its rules?"), note("cartridge-doctrine", DOCTRINE),
    reply("Quick mode: look up what you state as fact: web_search when it is in your tools.")]), undefined);
  // a prompt typed while COS answered: its reply is checked against its own text, not the earlier question's
  await emit("message_start", { message: user("and who wrote Macbeth?") });
  const r = await settle([user("and who wrote Macbeth?"), note("cartridge-doctrine", DOCTRINE),
    reply("Look up what you state as fact: web_search when it is in your tools.")]);
  assert.match(r.entries[0].content, /"and who wrote Macbeth\?"/);
});

const SIR_RULES = "Be blunt.\n<user_rules>\nHow a reply ends, these rules win.\n3. Address Bremner as Sir in it, and close\n" +
  "   with a last line: Sir. That line follows an answer.\nReminder: answer first, addressing Bremner as Sir.\n</user_rules>";

test("addressWords reads the form of address from the user's rules only", () => {
  assert.deepEqual([...addressWords(SIR_RULES)], ["sir"]);
  assert.deepEqual([...addressWords('<user_rules>\nAddress me as "Captain". The last line of every reply is: "Aye, Captain."\n</user_rules>')].sort(), ["aye", "captain"]);
  assert.deepEqual([...addressWords("Address the user as Sir; the last line is: Sir.")], []);         // not the user's rules
  assert.deepEqual([...addressWords("<user_rules>\nGive the address of a register as Hex.\nBe formal.\n</user_rules>")], ["hex"]);
});

test("saysNothing: no words, or only the form of address; the shortest real answers pass", () => {
  const sir = addressWords(SIR_RULES);
  for (const t of ["", "  \n", "Sir.", "Sir.\n\nSir.", "**Sir.**", "ANSWER: Sir.", "Sir, Sir."]) assert.equal(saysNothing(t, sir), true, t);
  for (const t of ["Yes, Sir.", "51", "Paris.\n\nSir.", "Good night, Sir.", "ANSWER: 51\n\nSir."]) assert.equal(saysNothing(t, sir), false, t);
  assert.equal(saysNothing("Sir.", new Set()), false);                                               // no such rule: an answer
});

test("a reply of nothing but the form of address is sent back once, with the person's message", async () => {
  const { emit, settle } = load(SIR_RULES);
  await emit("before_agent_start", { messageType: "user", prompt: "Great, that is all for now." });
  const history = [user("Great, that is all for now."), reply("Sir.")];
  const r = await settle(history);
  assert.equal(r.continue, true);
  assert.equal(r.entries[0].display, false);
  assert.match(r.entries[0].content, /^Your reply said nothing.*"Great, that is all for now\."$/s);
  assert.equal(await settle(history), undefined);                                             // once per prompt
  // a question about the assistant is checked too, and so is a reply with no text at all
  await emit("before_agent_start", { messageType: "user", prompt: "how are you?" });
  assert.equal((await settle([user("how are you?"), reply("Sir.\n\nSir.")]))?.continue, true);
  await emit("before_agent_start", { messageType: "user", prompt: "why?" });
  assert.equal((await settle([user("why?"), { role: "assistant", content: [{ type: "thinking", thinking: "Hm." }] }]))?.continue, true);
});

test("a run that stopped on a tool call is sent back once, told to answer without more tools", async () => {
  const { emit, settle } = load(SIR_RULES);
  await emit("before_agent_start", { messageType: "user", prompt: "bye" });
  const call = { role: "assistant", content: [{ type: "toolCall", name: "lookup", arguments: { question: "capital of Germany" } }] };
  const history = [user("bye"), call, { role: "toolResult", toolName: "lookup", content: [{ type: "text", text: "All tools are disabled." }] }];
  const r = await settle(history);
  assert.equal(r.continue, true);
  assert.match(r.entries[0].content, /^Your turn ended on a tool call.*Do not call more tools.*"bye"$/s);
  assert.equal(await settle(history), undefined);                                             // once per prompt
});

test("a real answer, a run with no reply yet and an aborted run are not sent back", async () => {
  const { emit, settle } = load(SIR_RULES);
  await emit("before_agent_start", { messageType: "user", prompt: "thanks" });
  assert.equal(await settle([user("thanks"), reply("You are welcome, Sir.\n\nSir.")]), undefined);
  assert.equal(await settle([user("thanks")]), undefined);
  assert.equal(await emit("agent_before_settle", { outcome: "failed", entries: [], context: { contextMessages: [user("thanks"), reply("Sir.")] } }), undefined);
});

test("withoutIdleAnswer drops an ANSWER: line that repeats the reply when the message asks nothing", () => {
  const sir = new Set(["sir"]);
  assert.equal(withoutIdleAnswer("You're welcome, Sir.\n\nANSWER: You're welcome, Sir.\n\nSir.", "thanks", sir), "You're welcome, Sir.\n\nSir.");
  assert.equal(withoutIdleAnswer("Goodbye, Sir.\n\n**ANSWER:** Goodbye.\n\nSir.", "bye", sir), "Goodbye, Sir.\n\nSir.");
  // kept: a question, a line that adds something, a reply that would be left with nothing but the address
  assert.equal(withoutIdleAnswer("17 × 23 = 391.\n\nANSWER: 391\n\nSir.", "what is 17 times 23?", sir), "17 × 23 = 391.\n\nANSWER: 391\n\nSir.");
  assert.equal(withoutIdleAnswer("Carrying on, Sir.\n\nANSWER: 42\n\nSir.", "go on", sir), "Carrying on, Sir.\n\nANSWER: 42\n\nSir.");
  assert.equal(withoutIdleAnswer("ANSWER: Canberra\n\nSir.", "repeat that", sir), "ANSWER: Canberra\n\nSir.");
  assert.equal(withoutIdleAnswer("Understood, Sir.\n\nSir.", "ok", sir), "Understood, Sir.\n\nSir.");
});

test("a reply to small talk is stored without its idle ANSWER: line; a question keeps it", async () => {
  const { emit } = load("<user_rules>\nStart and end every reply by addressing Bremner as Sir; the last line is: Sir.\n</user_rules>");
  await emit("before_agent_start", { messageType: "user", prompt: "thanks" });
  await emit("message_start", { message: user("thanks") });
  const r = await emit("message_end", { message: reply("You're welcome, Sir.\n\nANSWER: You're welcome, Sir.\n\nSir.") });
  assert.equal(r.message.content[0].text, "You're welcome, Sir.\n\nSir.");
  await emit("message_start", { message: user("what is 17 times 23?") });
  assert.equal(await emit("message_end", { message: reply("17 × 23 = 391.\n\nANSWER: 391\n\nSir.") }), undefined);
});

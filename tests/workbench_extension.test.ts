// Tests for pi-agent/extensions/workbench/logic.ts: the esp_board tool and the /doctor and /bg commands, with a fake
// exec that records every program run and a fake confirmation dialog.
// Run: node --test tests/workbench_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { CART_BIN, LOCAL_BIN, MAX_OUT, NOTES_SHOWN, background, doctor, espBoard, notebook } = await import("../pi-agent/extensions/workbench/logic.ts");
const BOARD = join(CART_BIN, "esp-board");
const DESCRIBED = "flash hello.bin (1234 bytes, built for esp32c3) from /p to ESP32-C3 (MAC aa:bb:cc:dd:ee:ff) on /dev/ttyUSB0";

/** A fake exec: answers from a table keyed by the first argument and records every call. */
function fake(answers: Record<string, { code?: number; out: string; killed?: boolean }>) {
  const calls: { cmd: string; args: string[]; timeout: number }[] = [];
  const exec = async (cmd: string, args: string[], timeout: number) => {
    calls.push({ cmd, args, timeout });
    const a = answers[args[0]] ?? answers[""] ?? { out: "" };
    return { code: a.code ?? 0, out: a.out, killed: a.killed ?? false };
  };
  return { exec, calls };
}

test("flash describes the image, asks the user, and flashes only after a yes", async () => {
  const { exec, calls } = fake({ describe: { out: DESCRIBED + "\n" }, flash: { out: "FLASHED hello.bin (1234 bytes) to /dev/ttyUSB0" } });
  const asked: string[] = [];
  const out = await espBoard({ action: "flash", dir: "/p" }, { exec, hasUI: true, confirm: async (t, m) => (asked.push(`${t} | ${m}`), true) });
  assert.deepEqual(asked, [`Flash the ESP32 board? | ${DESCRIBED}`]);
  assert.deepEqual(calls.map((c) => [c.cmd, ...c.args]), [[BOARD, "describe", "/p"], [BOARD, "flash", "/p"]]);
  assert.equal(out, "FLASHED hello.bin (1234 bytes) to /dev/ttyUSB0");
});

test("flash writes nothing when the user says no or there is no one to ask", async () => {
  for (const [hasUI, answer, expect] of [[true, false, "Not flashed: the user said no."], [false, true, "Not flashed: flashing needs the user's yes"]] as const) {
    const { exec, calls } = fake({ describe: { out: DESCRIBED } });
    let asked = 0;
    const out = await espBoard({ action: "flash", dir: "/p", port: "/dev/ttyUSB1" }, { exec, hasUI, confirm: async () => (asked++, answer) });
    assert.ok(out.startsWith(expect), out);
    assert.ok(out.includes(DESCRIBED));
    assert.deepEqual(calls.map((c) => c.args), [["describe", "/p", "--port", "/dev/ttyUSB1"]]);
    assert.equal(asked, hasUI ? 1 : 0);
  }
});

test("flash of an unbuilt project returns esp-board's message without asking", async () => {
  const { exec } = fake({ describe: { code: 1, out: "esp-board: /p is not built yet: run esp-board build /p" } });
  const out = await espBoard({ action: "flash", dir: "/p" }, { exec, hasUI: true, confirm: async () => assert.fail("asked") });
  assert.equal(out, "esp-board: /p is not built yet: run esp-board build /p\n[esp-board exit code 1]");
});

test("build, monitor and ports pass their options, and monitor's time is bounded", async () => {
  const { exec, calls } = fake({ "": { out: "ok" } });
  const deps = { exec, hasUI: false, confirm: async () => false };
  await espBoard({ action: "build", dir: "/p", target: "esp32s3" }, deps);
  await espBoard({ action: "monitor", seconds: 999, until: "ready", elf: "/p/build/a.elf" }, deps);
  await espBoard({ action: "ports" }, deps);
  assert.deepEqual(calls.map((c) => c.args), [
    ["build", "/p", "--target", "esp32s3"],
    ["monitor", "--seconds", "120", "--until", "ready", "--elf", "/p/build/a.elf"],
    ["ports"],
  ]);
  assert.equal(calls[1].timeout, 150_000);
  assert.equal(await espBoard({ action: "build" }, deps), "esp_board build needs dir: the ESP-IDF project folder");
});

test("long output is cut and a killed program is reported", async () => {
  const { exec } = fake({ build: { out: "x".repeat(MAX_OUT + 100), killed: true } });
  const out = await espBoard({ action: "build", dir: "/p" }, { exec, hasUI: false, confirm: async () => false });
  assert.ok(out.length < MAX_OUT + 200);
  assert.ok(out.includes(`[output truncated: ${MAX_OUT + 100} chars]`));
  assert.ok(out.endsWith("[esp-board was killed (timeout 900 s or abort); output may be incomplete]"));
});

test("/doctor shows the report even though cos-doctor exits with the number of problems", async () => {
  const { exec, calls } = fake({ "": { code: 2, out: "MISSING ngspice\n\n2 problems\n" }, "--online": { code: 0, out: "all OK\n" } });
  assert.equal(await doctor(exec, false), "MISSING ngspice\n\n2 problems");
  assert.equal(await doctor(exec, true), "all OK");
  assert.deepEqual(calls.map((c) => [c.cmd, ...c.args]), [[join(LOCAL_BIN, "cos-doctor")], [join(LOCAL_BIN, "cos-doctor"), "--online"]]);
});

test("/bg queues the question with cos-job and needs a question", async () => {
  const { exec, calls } = fake({ add: { out: "20261218-230000-what-is-i2c\n" } });
  assert.equal(await background(exec, "  what is I2C clock stretching "),
    "Queued as 20261218-230000-what-is-i2c. A notification comes when the answer is saved; cos-job list shows the queue.");
  assert.deepEqual(calls[0].args, ["add", "what is I2C clock stretching"]);
  assert.ok((await background(exec, " ")).startsWith("Usage: /bg QUESTION"));
});

test("/notebook lists the newest notes and forgets one by its number", async () => {
  const books = mkdtempSync(join(tmpdir(), "notebook-"));
  try {
    const calls: string[][] = [];
    const exec = async (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return { code: 0, out: "", killed: false }; };
    assert.match(await notebook(exec, "forget 1", books), /^Run \/notebook first/);
    assert.match(await notebook(exec, "", books), /^The notebook is empty/);
    const month = join(books, "COS notebook", "2026-12");
    mkdirSync(month, { recursive: true });
    for (let i = 0; i < NOTES_SHOWN + 2; i++) {
      const f = join(month, `Notebook 2026-12-${String(i + 1).padStart(2, "0")} q${i}.md`);
      writeFileSync(f, `# Question ${i}?\n\nanswer\n`);
      utimesSync(f, 1_800_000_000 + i, 1_800_000_000 + i);
    }
    const listed = await notebook(exec, "", books);
    assert.match(listed, /^Your notebook, newest first[^\n]*\n1\. 2026-12-17  Question 16\?\n2\. 2026-12-16  Question 15\?/);
    assert.match(listed, /\(2 older notes in /);
    // a note saved after the list was shown does not move the numbers the person saw
    const newer = join(month, "Notebook 2026-12-18 q99.md");
    writeFileSync(newer, "# Question 99?\n\nanswer\n");
    utimesSync(newer, 1_900_000_000, 1_900_000_000);
    assert.equal(await notebook(exec, "forget 2", books), "Forgotten: 2026-12-16  Question 15?");
    assert.deepEqual(calls, [[join(LOCAL_BIN, "books-index")]]);
    assert.match(await notebook(exec, "forget 2", books), /^There is no note 2/);   // already forgotten
    assert.equal(await notebook(exec, "forget 3", books), "Forgotten: 2026-12-15  Question 14?");
    rmSync(newer);
    assert.match(await notebook(exec, "", books), /\n2\. 2026-12-14  Question 13\?/);
    assert.match(await notebook(exec, "forget 99", books), /^There is no note 99/);
    assert.match(await notebook(exec, "everything", books), /^usage:/);
    assert.match(await notebook(exec, "", ""), /^No books folder/);
  } finally {
    rmSync(books, { recursive: true, force: true });
  }
});

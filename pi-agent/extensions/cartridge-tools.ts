/**
 * cartridge-tools: typed Pi tools around the verified CLI helpers in ~/.local/share/cartridges/bin.
 * A 4B model reliably calls tools that are in its tool list, but ignores shell commands described in
 * prose (seen in testing), so every lookup/verification helper is exposed as a real tool.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BIN = join(homedir(), ".local/share/cartridges/bin");
const MAX_OUT = 5000;

function text(t: string) {
  const s = t.trim() || "(no output)";
  const out = s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n...[output truncated: ${s.length} chars]` : s;
  return { content: [{ type: "text" as const, text: out }], details: {} };
}

export default function (pi: ExtensionAPI) {
  const run = async (cmd: string, args: string[], signal: AbortSignal | undefined, cwd: string, timeout = 120_000) => {
    try {
      const r = await pi.exec(join(BIN, cmd), args, { signal, timeout, cwd });
      let out = `${r.stdout ?? ""}${r.stderr ? "\n" + r.stderr : ""}`;
      if (r.killed) out += `\n[${cmd} was killed (timeout ${timeout / 1000} s or abort); output may be incomplete]`;
      else if (r.code !== 0) out += `\n[${cmd} exit code ${r.code}]`;
      return text(out);
    } catch (e) {
      return text(`${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // esp_reg reads ESP-IDF's register headers: without Developer tools it could only fail, so it is not offered
  if (existsSync(join(homedir(), ".espressif/v6.1/esp-idf/components/soc"))) pi.registerTool({
    name: "esp_reg",
    label: "ESP register lookup",
    description:
      "Look up an ESP32-family register in the installed ESP-IDF v6.1 headers: exact address, header:line and every " +
      "bit field. Accepts partial register names (GPIO_ENABLE, FUNC5_OUT, IO_MUX_GPIO5, UART_CONF0) or a field name " +
      "(MCU_SEL). If nothing matches, the register does not exist under that name." +
      " Use esp_reg for every ESP32 register address or bit field; never grep, cat or read the register header files yourself.",
    promptSnippet: "Look up ESP32 register addresses and bit fields (ESP-IDF v6.1 headers)",
    parameters: Type.Object({
      name: Type.String({ description: "register or field name, partial OK, e.g. GPIO_ENABLE_W1TS" }),
      chip: Type.Optional(StringEnum(["esp32", "esp32s3", "esp32c3", "esp32c6"] as const)),
    }),
    async execute(_id, p, signal, _u, ctx) {
      return run("esp-reg", [p.name, ...(p.chip ? ["--chip", p.chip] : [])], signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "kb_search",
    label: "Library search",
    description:
      "Ranked full-text search over the user's technical library (C99 standard, K&R, Intel SDM, RISC-V and Xtensa ISA " +
      "manuals, ESP32 TRM/datasheet, ESP-IDF v6.1 docs, electronics and maths textbooks). Returns the best pages with " +
      "citations. Put exact identifiers or phrases in double quotes inside the query." +
      " Use kb_search to find facts in the user's books and docs before answering from memory; then use kb_page to read the hit, and cite it as (title, PDF p.N).",
    promptSnippet: "Search the user's books and the ESP-IDF v6.1 docs (ranked, with page citations)",
    parameters: Type.Object({
      query: Type.String({ description: "keywords; quote exact identifiers, e.g. \"GPIO_FUNCx_OUT_SEL\" output enable" }),
      book: Type.Optional(Type.String({ description: "optional: only titles containing this text (ignored if no title matches)" })),
    }),
    async execute(_id, p, signal, _u, ctx) {
      const a = ["search", p.query, ...(p.book ? ["--book", p.book] : [])];
      return run("kb", a, signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "kb_page",
    label: "Read library page",
    description: "Read one page (or up to 3 consecutive pages) of a source found with kb_search. Page numbers are PDF pages. Long pages are returned in parts: when the output says the page continues, call again with from.",
    promptSnippet: "Read a page found by kb_search",
    parameters: Type.Object({
      title: Type.String({ description: "words from the source title as printed by kb_search" }),
      page: Type.Number(),
      count: Type.Optional(Type.Number({ minimum: 1, maximum: 3 })),
      from: Type.Optional(Type.Number({ minimum: 0, description: "character offset, when the previous read said the page continues" })),
    }),
    async execute(_id, p, signal, _u, ctx) {
      return run("kb", ["page", p.title, String(p.page), String(Math.min(3, p.count ?? 1)), ...(p.from ? ["--from", String(p.from)] : [])], signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "isa",
    label: "Instruction reference",
    description:
      "Exact instruction reference from the manuals: x86 (Intel SDM: opcodes, description, operation, flags), xtensa " +
      "(Xtensa ISA Reference Manual: syntax, required option, operation, and whether the ESP32 assembler accepts it), " +
      "riscv (encoding, manual text, pseudo-instruction forms). If nothing is found, the instruction does not exist." +
      " Use isa before using or explaining any assembly instruction whose exact semantics, operands or flags you are not certain of.",
    promptSnippet: "Look up an assembly instruction in the official ISA manuals",
    parameters: Type.Object({
      arch: StringEnum(["x86", "xtensa", "riscv"] as const),
      mnemonic: Type.String({ description: "e.g. imul, jne, l32r, call8, mulhsu" }),
    }),
    async execute(_id, p, signal, _u, ctx) {
      return run("isa", [p.arch, p.mnemonic], signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "verify",
    label: "Verify artifact",
    description:
      "Check a file with the right tool: .c (strict C99 compile check, then run with sanitizers if it has main()), " +
      ".S/.s/.asm (assemble for x86-64, rv32, rv64 or xtensa and run it with the test program if given), .py (run " +
      "with SymPy etc.), .cir (ngspice simulation). Prints PASS/OK or FAIL with the errors. For assembly, `test` is a " +
      "C file whose main() calls the function and returns 0 on success. `target` runs C on an emulated ESP32/ESP32-C3." +
      " After writing or editing any .c, .S, .py or .cir file, call verify on it and fix every problem until it passes, before giving your answer.",
    promptSnippet: "Compile/assemble/run/simulate a file and report PASS or FAIL",
    parameters: Type.Object({
      path: Type.String(),
      test: Type.Optional(Type.String({ description: "C test program for assembly functions" })),
      arch: Type.Optional(StringEnum(["x86-64", "rv32", "rv64", "xtensa"] as const)),
      target: Type.Optional(StringEnum(["esp32", "esp32c3"] as const)),
    }),
    async execute(_id, p, signal, _u, ctx) {
      const a = [...(p.arch ? ["--arch", p.arch] : []), ...(p.target ? ["--target", p.target] : []), p.path, ...(p.test ? [p.test] : [])];
      return run("verify", a, signal, ctx.cwd, 300_000);
    },
  });

  // its compilers come with the Linux installer's Developer tools
  if (process.platform !== "win32") pi.registerTool({
    name: "asm_explain",
    label: "Compiler output",
    description:
      "Show the assembly gcc -O2 generates for a C function on a target (a local Compiler Explorer): x86-64 (AT&T), " +
      "x86-64-intel, rv32 (ESP32-C3), rv64, xtensa (ESP32, windowed ABI). Use it to learn calling conventions and idioms." +
      " Use asm_explain to see real compiler output for the target before writing assembly by hand, and copy its calling convention.",
    promptSnippet: "Show the assembly gcc generates for C code on x86-64 / RISC-V / Xtensa",
    parameters: Type.Object({
      arch: StringEnum(["x86-64", "x86-64-intel", "rv32", "rv64", "xtensa"] as const),
      code: Type.String({ description: "a complete C function, e.g. int f(int a, int b) { return a * b + 1; }" }),
      opt: Type.Optional(StringEnum(["-O0", "-O1", "-O2", "-Os"] as const)),
    }),
    async execute(_id, p, signal, _u, ctx) {
      return run("asm-explain", [p.arch, p.code, p.opt ?? "-O2"], signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "ecalc",
    label: "Electronics calculator",
    description:
      "Electronics calculator (SI prefixes and 4k7 notation): `ohm V=5 R=220` | `led VS VF I [E12|E24]` | " +
      "`divider VIN R1 R2` | `divider VIN VOUT [E24|E96]` | `rc R C` | `rc fc=1k C=100n` | `lc L C` | `par R1 R2 ...` | " +
      "`ser R1 R2 ...` | `eseries 5k3 [E24|E96]` | `db RATIO [--power]` | `adc BITS VREF`." +
      " Use ecalc for electronics arithmetic instead of computing by hand, and show its formula in the answer.",
    promptSnippet: "Electronics arithmetic: Ohm's law, LED resistor, dividers, RC/LC, E-series",
    parameters: Type.Object({ args: Type.String({ description: "e.g. led 5 2.0 20mA" }) }),
    async execute(_id, p, signal, _u, ctx) {
      return run("ecalc", p.args.trim().split(/\s+/), signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "math_check",
    label: "Math equality check",
    description:
      "Check whether two mathematical answers are equal (numbers, expressions, equations, sets/lists; LaTeX \\frac and " +
      "\\sqrt accepted). Symbolic simplification first, then random numeric tests. Prints EQUAL, NOT EQUAL or UNSURE." +
      " Use math_check to confirm your final math answer against an independently computed result.",
    promptSnippet: "Check two math answers for equality (SymPy)",
    parameters: Type.Object({ answer: Type.String(), expected: Type.String() }),
    async execute(_id, p, signal, _u, ctx) {
      return run("mcheck", [p.answer, p.expected], signal, ctx.cwd);
    },
  });

  pi.registerTool({
    name: "vote",
    label: "Majority vote",
    description:
      "Optional: solve a problem several times independently with the local model (half by step-by-step reasoning, half by " +
      "writing and running a SymPy program) and report every answer, the majority answer and the agreement. " +
      "Only use it when the user explicitly asks for a majority vote; it is not required before answering a maths question.",
    promptSnippet: "Optional majority vote: re-solve a problem N times independently",
    parameters: Type.Object({
      problem: Type.String({ description: "the complete problem statement, self-contained" }),
      kind: Type.Optional(StringEnum(["math", "number", "choice"] as const)),
      n: Type.Optional(Type.Number({ minimum: 2, maximum: 6 })),
    }),
    async execute(_id, p, signal, _u, ctx) {
      return run("vote", ["--kind", p.kind ?? "math", "--n", String(p.n ?? 4), p.problem], signal, ctx.cwd, 360_000);
    },
  });

  pi.registerTool({
    name: "pyrun",
    label: "Run Python",
    description:
      "Run a Python script (SymPy, mpmath, NumPy, SciPy, NetworkX, Z3, lcapy, pint available) in a sandbox without " +
      "network, 60 s limit. Print the results you need." +
      " For any non-trivial calculation (algebra, calculus, linear algebra, number theory, statistics), write a short SymPy/Python script and run it with pyrun instead of calculating by hand.",
    promptSnippet: "Run a Python/SymPy script in a sandbox",
    parameters: Type.Object({ path: Type.String({ description: "path of a .py file you wrote" }) }),
    async execute(_id, p, signal, _u, ctx) {
      return run("pyrun", [p.path], signal, ctx.cwd);
    },
  });
}

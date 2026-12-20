/**
 * workbench: the ESP32 board tool and three commands.
 *   esp_board  build, flash, monitor an ESP-IDF project on a USB board, or list the boards (offered only when
 *              ESP-IDF v6.1 is installed; flashing always asks the user first)
 *   /doctor    cos-doctor's health report (/doctor online also checks the web search provider)
 *   /bg Q      research Q in the background with cos-job; the answer goes to the notebook in the books folder
 *   /notebook  the newest notes in the notebook; /notebook forget N deletes one
 * The behaviour lives in logic.ts; this file registers it with Pi.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { background, doctor, espBoard, idfInstalled, notebook, type Exec } from "./logic.ts";

export default function (pi: ExtensionAPI) {
  const execWith = (signal: AbortSignal | undefined, cwd: string): Exec => async (cmd, args, timeout) => {
    try {
      const r = await pi.exec(cmd, args, { signal, timeout, cwd });
      return { code: r.code ?? 1, out: `${r.stdout ?? ""}${r.stderr ? "\n" + r.stderr : ""}`, killed: !!r.killed };
    } catch (e) {
      return { code: 127, out: `${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}`, killed: false };
    }
  };

  if (idfInstalled()) {
    pi.registerTool({
      name: "esp_board",
      label: "ESP32 board",
      description:
        "Work with an ESP32 board on USB, using ESP-IDF v6.1. action=build compiles the project in dir (optional target " +
        "esp32/esp32s3/esp32c3/esp32c6) and returns only errors, warnings and the image size. action=flash writes the built " +
        "project to the board; the user is asked first and may say no. action=monitor resets the board and returns its " +
        "serial output for seconds (default 10, at most 120), stopping early at the regex until or after a crash, with " +
        "crash backtraces decoded to function and file:line when elf (build/NAME.elf) is given. action=ports lists the " +
        "connected boards. Without port, the one connected board is used.",
      promptSnippet: "Build, flash (asks the user) and monitor an ESP-IDF project on a USB ESP32 board",
      promptGuidelines: [
        "For ESP32 firmware on a real board, loop: esp_board build, fix errors, esp_board flash, esp_board monitor with elf, then fix from the decoded backtrace.",
      ],
      parameters: Type.Object({
        action: StringEnum(["build", "flash", "monitor", "ports"] as const),
        dir: Type.Optional(Type.String({ description: "ESP-IDF project folder (build and flash)" })),
        target: Type.Optional(StringEnum(["esp32", "esp32s3", "esp32c3", "esp32c6"] as const)),
        port: Type.Optional(Type.String({ description: "serial port, e.g. /dev/ttyUSB0; omit when one board is connected" })),
        seconds: Type.Optional(Type.Number({ description: "monitor: how long to listen (1-120)" })),
        until: Type.Optional(Type.String({ description: "monitor: stop when the output matches this regex" })),
        elf: Type.Optional(Type.String({ description: "monitor: the app's ELF file, to decode backtraces" })),
      }),
      async execute(_id, p, signal, _u, ctx) {
        const text = await espBoard(p, {
          exec: execWith(signal, ctx.cwd),
          hasUI: ctx.hasUI,
          confirm: (title, message) => ctx.ui.confirm(title, message, { signal }),   // an abort closes the question
        });
        return { content: [{ type: "text" as const, text }], details: {} };
      },
    });
  }

  pi.registerCommand("doctor", {
    description: "Check every part of COS and show how to fix what is missing (/doctor online also checks web search)",
    handler: async (args, ctx) => {
      ctx.ui.notify(await doctor(execWith(undefined, ctx.cwd), args.trim() === "online"), "info");
    },
  });

  pi.registerCommand("bg", {
    description: "Research a question in the background; the answer is saved in your notebook (usage: /bg QUESTION)",
    handler: async (args, ctx) => {
      ctx.ui.notify(await background(execWith(undefined, ctx.cwd), args), "info");
    },
  });

  pi.registerCommand("notebook", {
    description: "The notes COS kept from searches and background research, newest first (/notebook forget N deletes one)",
    handler: async (args, ctx) => {
      ctx.ui.notify(await notebook(execWith(undefined, ctx.cwd), args), "info");
    },
  });
}

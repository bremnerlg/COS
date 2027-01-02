/**
 * desktop: verified desktop actions on Omarchy, through cos-desktop (~/.local/share/cartridges/desktop).
 *  - reflex: a typed or dictated message that is nothing but a desktop command ("set the volume to 20 percent",
 *    "look up Majora's Mask videos on YouTube") runs at once with no model call. A cheap check against the router's
 *    own patterns (`cos-desktop cues`, read once) comes first, so other messages never start a process; anything the
 *    router does not map to a command goes to the model as usual. With spoken replies on, the voice extension says a few words about it.
 *    /desktop reflex on|off turns it off and on; /desktop shows the state.
 *  - tools for the model: desktop_open, desktop_search, system_do. Each passes the person's latest message as
 *    --asked, so the browser opens only for a video or a web search they asked for, and a web app only when named.
 *  - nothing is registered outside a Hyprland session or without cos-desktop (other systems, WSL).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BIN = process.env.COS_DESKTOP_BIN || join(homedir(), ".local/share/cartridges/desktop/bin/cos-desktop");
const SETTINGS = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "desktop.json");
const TIMEOUT_MS = 30_000;
const MAX_REFLEX_CHARS = 200;                    // the router takes nothing longer (cos-desktop's MAX_TEXT)
const MEDIA = ["play", "pause", "toggle", "next", "previous"] as const;
const ACTIONS = [...MEDIA, "volume", "brightness", "focus", "remind", "windows", "status", "read"] as const;
const SAY_EVENT = "cos:say";                     // the voice extension speaks this (when replies are spoken)
const SPOKEN_DONE: Record<string, string> = { open: "Opened.", search: "The results are open.", media: "Done.",
  volume: "Volume set.", brightness: "Brightness set.", focus: "Switched.", remind: "Reminder set." };

type Result = { ok: boolean; action: string; target: string; observation: string; verified: boolean;
  needs_confirmation: boolean; error: string; command?: Record<string, unknown> | null };

/** cos-desktop's JSON result from a command's output, or a failure saying why there is none */
export function parse(args: string[], out: { stdout: string; stderr: string; code: number }): Result {
  try { return JSON.parse(out.stdout.trim().split("\n").pop() ?? ""); }
  catch {
    const error = out.stderr.trim().split("\n").pop() || `cos-desktop exited with ${out.code}`;
    return { ok: false, action: args[0], target: "", observation: "", verified: false, needs_confirmation: false, error };
  }
}

/** one line for the person or the model: what was done and checked, or why not */
export function summary(r: Result): string {
  if (r.ok) return `${r.verified ? "done, checked" : "done"}: ${r.observation}`;
  return `not done: ${r.error || "unknown error"}`;
}

/** a few words to say after an instant command */
export function spoken(r: Result): string {
  if (!r.ok) return `Not done: ${(r.error || "it failed").split(";")[0]}.`;
  if (r.action === "time" && r.observation) return r.observation;
  return SPOKEN_DONE[r.action] ?? "Done.";
}

function loadReflex(): boolean {
  try { return JSON.parse(readFileSync(SETTINGS, "utf8")).reflex !== false; } catch { return true; }
}

export default function (pi: ExtensionAPI) {
  if (!process.env.HYPRLAND_INSTANCE_SIGNATURE || !existsSync(BIN)) return;
  let reflex = loadReflex();
  const run = async (args: string[], signal?: AbortSignal) => parse(args, await pi.exec(BIN, args, { signal, timeout: TIMEOUT_MS }));
  let cues: RegExp[] | null = null;                 // the router's patterns, read on the first message that needs them
  const routerCues = async (): Promise<RegExp[]> => {
    if (cues) return cues;
    try {
      const list = JSON.parse((await pi.exec(BIN, ["cues"], { timeout: TIMEOUT_MS })).stdout).map((p: string) => new RegExp(p, "i"));
      if (list.length) cues = list;
      return list;
    } catch { return []; }
  };
  let asked = "";                                   // the person's latest message, passed to the tools as --asked

  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") asked = event.prompt ?? "";
  });
  pi.on("message_start", async (event) => {                     // a prompt that joined a running run (typed meanwhile)
    const m = event.message as { role?: string; content?: unknown };
    if (m?.role === "user" && typeof m.content === "string") asked = m.content;
    else if (m?.role === "user" && Array.isArray(m.content))
      asked = m.content.map((p: { type?: string; text?: string }) => (p.type === "text" ? p.text ?? "" : "")).join("\n");
  });

  pi.on("input", async (event, ctx) => {
    const text = (event.text ?? "").trim();
    if (!reflex || !text || text.startsWith("/") || (event.source !== "interactive" && event.source !== "extension")) return { action: "continue" };
    if (text.length > MAX_REFLEX_CHARS || !(await routerCues()).some((r) => r.test(text))) return { action: "continue" };
    const r = await run(["do", text]);
    if (!r.command) return { action: "continue" };                // not a desktop command: the model answers
    const line = summary(r);
    pi.sendMessage({ customType: "desktop", content: `[desktop] "${text}": ${line}`, display: true, details: r },
      { triggerTurn: false });
    ctx?.ui?.notify?.(line, r.ok ? "info" : "warning");
    pi.events?.emit(SAY_EVENT, spoken(r));
    return { action: "handled" };
  });

  pi.registerCommand("desktop", {
    description: "Desktop commands without the model: /desktop reflex on|off, /desktop to show the state",
    handler: async (args, ctx) => {
      const a = args.trim().split(/\s+/);
      if (a[0] === "reflex" && (a[1] === "on" || a[1] === "off")) {
        reflex = a[1] === "on";
        writeFileSync(SETTINGS, JSON.stringify({ reflex }) + "\n");
      }
      ctx.ui.notify(`desktop reflex ${reflex ? "on: plain desktop commands run without the model" : "off: everything goes to the model"}`, "info");
    },
  });

  const call = async (args: string[], signal: AbortSignal | undefined, ctx: any) => {
    let r = await run([...args, "--asked", asked], signal);
    if (r.needs_confirmation) {
      const yes = await ctx?.ui?.confirm?.("Allow this desktop action?", `${r.action} ${r.target}`.trim(), { signal });
      r = yes ? await run([...args, "--asked", asked, "--confirmed"], signal) : { ...r, error: "the person declined" };
    }
    return { content: [{ type: "text" as const, text: summary(r) }], details: r };
  };

  pi.registerTool({
    name: "desktop_open",
    label: "Open an app",
    description: "Open or focus an installed app by name (e.g. Spotify, Files). Never a web address or a file.",
    promptSnippet: "Open an installed app",
    parameters: Type.Object({ target: Type.String({ description: "the app's name" }) }),
    async execute(_id, p, signal, _onUpdate, ctx) { return call(["open", p.target], signal, ctx); },
  });

  pi.registerTool({
    name: "desktop_search",
    label: "Search the web or YouTube",
    description: "Show web or YouTube search results in the browser. Only when the person asked for a video or a web search.",
    promptSnippet: "Show web or YouTube search results",
    parameters: Type.Object({
      query: Type.String({ description: "what to search for" }),
      site: Type.Optional(StringEnum(["web", "youtube"], { description: "youtube for videos, else web" })),
    }),
    async execute(_id, p, signal, _onUpdate, ctx) { return call(["search", "--site", p.site ?? "web", p.query], signal, ctx); },
  });

  pi.registerTool({
    name: "system_do",
    label: "Desktop controls",
    description: "Media (play, pause, toggle, next, previous), volume (0-100, up, down, mute, unmute), brightness " +
      "(1-100, up, down), focus an open app, remind (minutes + message), list windows, status, read a window's text " +
      "(value: part of its class or title; only where Omarchy's agent computer exists). Each result is checked.",
    promptSnippet: "Media, volume, brightness, focus, reminders, windows",
    parameters: Type.Object({
      action: StringEnum([...ACTIONS], { description: "what to do" }),
      value: Type.Optional(Type.String({ description: "volume/brightness level or up/down/mute/unmute; the app for focus; the window for read" })),
      minutes: Type.Optional(Type.Number({ description: "remind: minutes from now" })),
      message: Type.Optional(Type.String({ description: "remind: the reminder text" })),
    }),
    async execute(_id, p, signal, _onUpdate, ctx) {
      const a = p.action as string;
      const args = (MEDIA as readonly string[]).includes(a) ? ["media", a]
        : a === "remind" ? ["remind", String(Math.round(p.minutes ?? 0)), ...(p.message ? [p.message] : [])]
        : a === "windows" || a === "status" ? [a]
        : [a, p.value ?? ""];
      return call(args, signal, ctx);
    },
  });
}

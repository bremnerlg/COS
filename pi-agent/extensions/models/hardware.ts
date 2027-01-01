/**
 * hardware: what this computer can hold, read from the computer COS runs on (never from anywhere else): the largest
 * graphics card's memory (nvidia-smi, else AMD's sysfs counter; none on CPU and integrated-GPU installs, COS_TIER)
 * and the RAM. fitOf says where a model file of a given size would run: on the card, in memory (partly on the CPU,
 * slower), or not at all. The Hugging Face browser shows it beside each file.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";

/** What this computer can hold, in MiB. */
export type Machine = { vramMiB: number; ramMiB: number };
/** Where a file would run. */
export type Fit = "card" | "memory" | "no";
/** Room a model needs beyond its file: the context and the compute buffers (a share of the file, and a fixed part). */
export const OVERHEAD_SHARE = 0.15;
export const OVERHEAD_MIB = 512;
/** The share of the RAM a model may take when it runs from memory. */
export const RAM_SHARE = 0.75;
/** The bytes per parameter of a 4-bit file (about 4.5 bits with its scales), to size a model from its parameters. */
export const BYTES_PER_PARAM_4BIT = 0.5625;
/** The words for each fit. */
export const FIT_WORDS: Record<Fit, string> = { card: "fits the graphics card", memory: "fits in memory (slower)", no: "too big for this computer" };

/** The largest NVIDIA card's memory, from nvidia-smi, in MiB (0 without one). */
function nvidiaMiB(): number {
  try {
    const r = spawnSync("nvidia-smi", ["--query-gpu=memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 5000 });
    if (r.status !== 0) return 0;
    return Math.max(0, ...r.stdout.split("\n").map((l) => Number(l.trim()) || 0));
  } catch { return 0; }
}

/** The largest AMD card's memory, from its sysfs counter, in MiB (0 without one). */
function amdMiB(drm = "/sys/class/drm"): number {
  let best = 0;
  try {
    for (const card of readdirSync(drm).filter((n) => /^card\d+$/.test(n))) {
      try { best = Math.max(best, Math.floor(Number(readFileSync(join(drm, card, "device/mem_info_vram_total"), "utf8").trim()) / 1048576)); } catch { /* not AMD */ }
    }
  } catch { /* no DRM */ }
  return best;
}

let cached: Machine | undefined;

/**
 * This computer's graphics memory and RAM (read once per session).
 * @param env the environment (COS_TIER cpu or igpu: no card of its own)
 * @returns the machine
 */
export function machine(env = process.env): Machine {
  if (cached) return cached;
  const ownCard = !/^(cpu|igpu)$/.test(env.COS_TIER ?? "");
  cached = { vramMiB: ownCard ? Math.max(nvidiaMiB(), amdMiB()) : 0, ramMiB: Math.floor(totalmem() / 1048576) };
  return cached;
}

/**
 * Where a model file of this size would run on a machine.
 * @param bytes the file's size
 * @param m the machine
 * @returns card, memory or no
 */
export function fitOf(bytes: number, m: Machine): Fit {
  const needMiB = (bytes / 1048576) * (1 + OVERHEAD_SHARE) + OVERHEAD_MIB;
  if (m.vramMiB && needMiB <= m.vramMiB) return "card";
  if (needMiB <= m.ramMiB * RAM_SHARE) return "memory";
  return "no";
}

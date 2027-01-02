/**
 * cos-train, as COS's training extensions run it (this one and /pref): where training keeps its state, the program,
 * and the two ways of asking it something, for its JSON or for text a person reads. Each runs through Pi's exec, so a
 * test stands in a fake.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const TRAIN_HOME = process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training");
export const COS_TRAIN = join(homedir(), ".local/bin/cos-train");

/** A program run: its exit code and output (signal stops it early). */
export type Exec = (cmd: string, args: string[], timeout: number, signal?: AbortSignal) =>
  Promise<{ code: number; out: string; err?: string }>;

/** The rule id an argument names: "rule-3" or "3"; "" when it names none. */
export function ruleIdOf(arg: string): string {
  const m = /^(?:rule-)?(\d+)$/i.exec(arg.trim());
  return m ? `rule-${m[1]}` : "";
}

/**
 * Exec through Pi (pi.exec): a program that cannot start exits 127, one stopped by signal 130.
 * @param pi Pi's extension API
 */
export function piExec(pi: any): Exec {
  return async (cmd, args, timeout, signal) => {
    try {
      const r = await pi.exec(cmd, args, { timeout, ...(signal ? { signal } : {}) });
      return { code: r.code ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
    } catch (e) {
      if (signal?.aborted) return { code: 130, out: "", err: `${cmd}: aborted` };
      return { code: 127, out: "", err: `${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
}

/**
 * The two ways of running cos-train (with --in-cos) through exec.
 * @param exec how programs run (piExec)
 * @param bin the program (COS_TRAIN)
 * @returns cosTrain: with --json, its parsed output or { error } with why it failed; cosTrainText: the text a person
 *   reads, and whether it succeeded
 */
export function cosTrainCalls(exec: Exec, bin = COS_TRAIN) {
  const cosTrain = async (args: string[], timeout: number): Promise<any> => {
    if (!existsSync(bin)) return { error: "cos-train is not installed: run install.sh" };
    const r = await exec(bin, ["--json", "--in-cos", ...args], timeout);
    let doc: any = null;
    try { doc = JSON.parse(r.out); } catch { /* reported below */ }
    if (r.code === 0 && doc && typeof doc === "object") return doc;
    return { error: doc?.error || [r.out, r.err].filter(Boolean).join("\n").trim().slice(0, 300) || `cos-train exited ${r.code}` };
  };
  const cosTrainText = async (args: string[], timeout: number): Promise<{ ok: boolean; text: string }> => {
    if (!existsSync(bin)) return { ok: false, text: "cos-train is not installed: run install.sh" };
    const r = await exec(bin, ["--in-cos", ...args], timeout);
    const text = (r.code === 0 ? r.out : [r.out, r.err].filter(Boolean).join("\n")).trim();
    return { ok: r.code === 0, text: text || `cos-train exited ${r.code}` };
  };
  return { cosTrain, cosTrainText };
}

/**
 * pref: the rules COS follows in every answer, all through one command:
 *   /pref add TEXT     a rule for every answer (asks whether to use it at once, untested)
 *   /pref list         every rule, whether it is on and how its test went
 *   /pref test RULE    ask COS the rule's test questions with it, then offer to turn it on
 *   /pref on RULE      use it;   /pref off RULE   stop using it
 * Active rules reach every conversation in its system prompt and beside each question, re-read when they change.
 * Rules are separate from training (/train): training never makes or changes one. cos-train keeps them
 * (cartridges/train). COS_TRAIN_DUMP_PROMPT=FILE writes the system prompt to FILE (cos-train's over-refusal benchmark
 * uses COS's own). The behaviour lives in logic.ts (wire).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./logic.ts";

/** Register the pref extension with Pi. */
export default function (pi: ExtensionAPI) {
  wire(pi);
}

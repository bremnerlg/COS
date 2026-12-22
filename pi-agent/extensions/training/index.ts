/**
 * training: COS learns the person's preferences.
 *   /good [NOTE]     the last answer was good          /bad [WHY]   it was not (offers to answer again, fixing WHY)
 *   /better REPLY    the reply that was wanted instead  /pref RULE   a rule for every answer (proposed, tested, then active)
 *   /train [SLOT]    retrain the weights from the feedback saved so far (fix /bad reasons, train, evaluate, deploy if
 *                    it passed), in the background; /train status shows how the newest one went
 *   /feedback        the newest records; /feedback forget N deletes one
 *   /training STEP   run any training step yourself, no model involved (/training alone lists the steps)
 * Active rules reach every conversation in its system prompt and beside each question, re-read when they change. In
 * the train mode (/mode train) COS gets tools that run cos-train: summarise feedback,
 * draft rules from /bad notes, propose and test rules, build datasets, train, evaluate and deploy adapters. /training
 * runs the same tools directly. Steps that stop the model server, train or deploy ask first.
 * COS_TRAIN_DUMP_PROMPT=FILE writes the system prompt to FILE (cos-train's over-refusal benchmark uses COS's own).
 * The behaviour lives in logic.ts (wire); this file gives it the tools' parameter schemas.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { wire } from "./logic.ts";

const PARAMS: Record<string, ReturnType<typeof Type.Object>> = {
  feedback_summary: Type.Object({}),
  rule_draft: Type.Object({
    ids: Type.Optional(Type.Array(Type.String(), { description: "fb-N ids of /bad notes (default: every /bad note that is not a rule yet)" })),
  }),
  rule_list: Type.Object({}),
  rule_propose: Type.Object({
    text: Type.String({ description: "the rule, one sentence" }),
    must: Type.Optional(Type.String({ description: "regex every answer must match" })),
    must_not: Type.Optional(Type.String({ description: "regex no answer may match" })),
    prompts: Type.Optional(Type.Array(Type.String(), { description: "prompts to test it on (default: an everyday set)" })),
  }),
  rule_test: Type.Object({ id: Type.String({ description: "rule-N" }) }),
  rule_activate: Type.Object({ id: Type.String(), retire: Type.Optional(Type.Boolean()) }),
  dataset_build: Type.Object({
    slot: Type.String({ description: "core (C3P0), fast (WALL-E), abl (COS) or uabl (Skynet)" }),
    replay: Type.Optional(Type.Number({ description: "self-written everyday answers to add as SFT records" })),
    preserve: Type.Optional(Type.Number({ description: "ablation-preserving pairs to add (direct answer over a hedge)" })),
  }),
  job_create: Type.Object({
    slot: Type.String(), method: Type.String({ description: "sft or dpo" }), dataset: Type.String({ description: "ds-N" }),
    target: Type.Optional(Type.String({ description: "local (default) or colab" })),
    rank: Type.Optional(Type.Number({ description: "LoRA rank (default 8)" })),
    lr: Type.Optional(Type.Number({ description: "learning rate (default depends on method)" })),
    epochs: Type.Optional(Type.Number({ description: "training epochs (default 2)" })),
    max_steps: Type.Optional(Type.Number({ description: "stop after this many optimizer steps (a short trial)" })),
  }),
  job_run: Type.Object({ id: Type.String({ description: "job-N" }) }),
  job_status: Type.Object({ id: Type.Optional(Type.String()) }),
  job_eval: Type.Object({ id: Type.String({ description: "job-N, trained" }) }),
  deploy: Type.Object({ id: Type.String({ description: "job-N" }), name: Type.String({ description: "short name: lower-case letters, digits, dashes" }) }),
  rollback: Type.Object({}),
};

export default function (pi: ExtensionAPI) {
  wire(pi, PARAMS);
}

/**
 * training: COS learns the person's preferences, all through one command, in the order it is used:
 *   /train good [WHY]  /train bad WHY  /train better EXAMPLE   rate the last answer
 *   /train synthesize [N] [FEEDBACK...|all|select]   the model writes N examples (3) of the feedback not yet read, or
 *                      of the feedback named (a number from /train list, or fb-3), every piece in turn or the one
 *                      picked; the person reviews them (approve, correct, skip, discard)
 *   /train run         build the data, train and evaluate an adapter in the background
 *   /train status      the run's stages and training step;  /train cancel  stop it and remove what it made
 *   /train deploy      use the adapter that passed;          /train undo    take the newest deployment back out
 *   /train list, /train forget N|all   the feedback records
 * Rules are not part of it: /pref (the pref extension) makes them and puts them in every answer.
 * cos-train does the work (cartridges/train); steps that stop the model server, train or deploy ask first.
 * The behaviour lives in logic.ts (wire); the review's scrolling dialog in pager.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./logic.ts";
import { askInPager } from "./pager.ts";

/** Register the training extension with Pi, its review asking in the scrolling dialog in Pi's terminal UI. */
export default function (pi: ExtensionAPI) {
  wire(pi, askInPager);
}

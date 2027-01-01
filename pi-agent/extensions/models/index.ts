/**
 * models: the models on this computer that COS did not install, offered beside its assistants.
 *   /models    every model found, where it came from, and its /model name or why it cannot run
 * At each session's start it looks in Hugging Face's cache, Ollama's store and COS's models folder, writes a
 * found-NAME profile for each GGUF chat model and adds those models to Pi's /model picker; picking one switches the
 * model server to it (cartridges.ts). Options › Models & server lists them (Models on this computer) and browses
 * Hugging Face (hf.ts: search, a model's files, downloads by cos-hf; hardware.ts says what fits this computer).
 * The behaviour lives in logic.ts (wire).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./logic.ts";

/** Register the models extension with Pi. */
export default function (pi: ExtensionAPI) {
  wire(pi as any);
}

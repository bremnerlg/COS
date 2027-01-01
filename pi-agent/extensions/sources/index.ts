/**
 * sources: which information sources COS may use, each one on or off.
 *   /source                      the Lookup options menu
 *   /source list                 every source and whether it is on
 *   /source disable NAME...      turn sources off (wikipedia, stackexchange, webfetch, websearch, library, so, ...)
 *   /source enable NAME...       turn them back on
 *   /options                     COS's options, with Lookup options
 * A lookup source turned off is never searched (the lookup engine reads the same settings file); a web or library
 * tool turned off is taken out of the model's tools. The behaviour lives in logic.ts (wire).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installedSources } from "../lookup/sources.ts";
import { wire } from "./logic.ts";

/** Register the sources extension with Pi. */
export default function (pi: ExtensionAPI) {
  wire(pi as any, () => installedSources());
}

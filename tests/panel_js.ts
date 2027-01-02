// Loads the COS panel's JavaScript (cartridges/desktop/panel/*.js) in Node the way the Omarchy shell's QML engine
// runs it: each file in its own context, its ".import X.js as Name" lines giving it the other files as Name, and
// without the methods that engine lacks, so a call to one fails here too.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

/** The panel's folder. */
export const panel = join(dirname(dirname(fileURLToPath(import.meta.url))), "cartridges", "desktop", "panel");

/** Removes what the shell's JavaScript does not have (ES2019 and later methods). */
const MISSING = `delete Array.prototype.flat; delete Array.prototype.flatMap; delete Array.prototype.at;
  delete String.prototype.trimStart; delete String.prototype.trimEnd; delete String.prototype.at;
  delete String.prototype.replaceAll; delete Object.fromEntries;`;

/**
 * Load a panel JS file the way QML does.
 * @param name the file in the panel folder
 * @param loaded the files loaded so far, by name (each loads once)
 * @returns the file's functions and values
 */
export function load(name: string, loaded: Record<string, any> = {}): any {
  if (loaded[name]) return loaded[name];
  const source = readFileSync(join(panel, name), "utf8");
  const context: any = vm.createContext({});
  vm.runInContext(MISSING, context);
  for (const m of source.matchAll(/^\.import "([^"]+)" as (\w+)$/gm)) context[m[2]] = load(m[1], loaded);
  vm.runInContext(source.replace(/^\.(pragma|import) .*$/gm, ""), context, { filename: name });
  return (loaded[name] = context);
}

/** A value made in a panel context as a plain object, so deepEqual compares it by content. */
export const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

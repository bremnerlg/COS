// The lookup sources this machine has, for the lookup tool's scope list (kept out of index.ts so tests can load it).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SOURCES_TSV = join(homedir(), ".local/share/cartridges/lookup/sources.tsv");

/** the data folder (LOOKUP_BOOKS in ~/.config/cos/env) */
function booksDir(): string {
  if (process.env.LOOKUP_BOOKS) return process.env.LOOKUP_BOOKS;
  try {
    const m = readFileSync(join(homedir(), ".config/cos/env"), "utf8").match(/^LOOKUP_BOOKS="?([^"\n]*)"?$/m);
    if (m) return m[1];
  } catch { /* no settings yet */ }
  return join(homedir(), "Documents/notes/Books");
}

/** the lookup sources this machine has (an archive in the kiwix folder, a built index, or the books): key and label */
export function installedSources(tsv = SOURCES_TSV, books = booksDir()): [string, string][] {
  let zims: string[] = [];
  try { zims = readdirSync(join(books, "kiwix")); } catch { /* no archives */ }
  const out: [string, string][] = [];
  try {
    for (const line of readFileSync(tsv, "utf8").split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue;
      const [key, kind, prefix, , label] = line.split("\t");
      if (kind === "bk" || zims.some((z) => z.startsWith(prefix) && z.endsWith(".zim")) || existsSync(join(books, "index", key))) out.push([key, label]);
    }
  } catch { /* no lookup installed */ }
  return out;
}

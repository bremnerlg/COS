// The lookup sources this machine has, for the lookup tool's scope list (kept out of index.ts so tests can load it).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SOURCES_TSV = join(homedir(), ".local/share/cartridges/lookup/sources.tsv");

/** KEY from the installer's env file (~/.config/cos/env), or "" */
function envFile(key: string): string {
  try {
    const m = readFileSync(join(homedir(), ".config/cos/env"), "utf8").match(new RegExp(`^${key}="?([^"\\n]*)"?$`, "m"));
    return m ? m[1] : "";
  } catch { return ""; }                              // no settings yet
}

/** the data folder (LOOKUP_BOOKS): the environment, then the env file */
function booksDir(): string {
  return process.env.LOOKUP_BOOKS || envFile("LOOKUP_BOOKS") || join(homedir(), "Documents/notes/Books");
}

/** the Kiwix archive folder (LOOKUP_ZIMS) or the index folder (LOOKUP_INDEX), found as lookup itself finds it
 *  (cartridges/lookup/lk/conf.py data_folder): the environment; a LOOKUP_BOOKS in the environment without it means
 *  BOOKS/SUB; then the env file; then BOOKS/SUB. An installation keeps them outside the books folder. */
export function dataFolder(key: string, sub: string): string {
  if (process.env[key]) return process.env[key] as string;
  if (process.env.LOOKUP_BOOKS) return join(process.env.LOOKUP_BOOKS, sub);
  return envFile(key) || join(booksDir(), sub);
}

/** the lookup sources this machine has (an archive in the Kiwix folder, a built index, or the books): key, label and
 *  kind (wp: articles, se: Stack Exchange, bk: the books) */
export function installedSources(tsv = SOURCES_TSV, zimDir = dataFolder("LOOKUP_ZIMS", "kiwix"),
  indexDir = dataFolder("LOOKUP_INDEX", "index")): [string, string, string][] {
  let zims: string[] = [];
  try { zims = readdirSync(zimDir); } catch { /* no archives */ }
  const out: [string, string, string][] = [];
  try {
    for (const line of readFileSync(tsv, "utf8").split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue;
      const [key, kind, prefix, , label] = line.split("\t");
      if (kind === "bk" || zims.some((z) => z.startsWith(prefix) && z.endsWith(".zim")) || existsSync(join(indexDir, key))) out.push([key, label, kind]);
    }
  } catch { /* no lookup installed */ }
  return out;
}

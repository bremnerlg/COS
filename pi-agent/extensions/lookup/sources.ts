// The lookup sources this machine has, for the lookup tool's scope list (kept out of index.ts so tests can load it).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SOURCES_TSV = join(homedir(), ".local/share/cartridges/lookup/sources.tsv");

type Folders = { zims: string; index: string };

/** the archive and index folders, by the rule of cartridges/lookup/lk/conf.py: LOOKUP_ZIMS and LOOKUP_INDEX from the
 *  environment; a LOOKUP_BOOKS given there takes its own kiwix and index subfolders before the paths in ENVFILE */
export function dataFolders(env: NodeJS.ProcessEnv = process.env, envFile = join(homedir(), ".config/cos/env")): Folders {
  let text = "";
  try { text = readFileSync(envFile, "utf8"); } catch { /* no settings yet */ }
  const saved = (key: string) => text.match(new RegExp(`^${key}="?([^"\\r\\n]*)"?\\r?$`, "m"))?.[1];
  const books = env.LOOKUP_BOOKS || saved("LOOKUP_BOOKS") || join(homedir(), "Documents/notes/Books");
  const folder = (key: string, sub: string) => env[key] || (!env.LOOKUP_BOOKS && saved(key)) || join(books, sub);
  return { zims: folder("LOOKUP_ZIMS", "kiwix"), index: folder("LOOKUP_INDEX", "index") };
}

/** the lookup sources this machine has (an archive in the archive folder, a built index, or the books): key and label */
export function installedSources(tsv = SOURCES_TSV, folders = dataFolders()): [string, string][] {
  let zims: string[] = [];
  try { zims = readdirSync(folders.zims); } catch { /* no archives */ }
  const out: [string, string][] = [];
  try {
    for (const line of readFileSync(tsv, "utf8").split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue;
      const [key, kind, prefix, , label] = line.split("\t");
      if (kind === "bk" || zims.some((z) => z.startsWith(prefix) && z.endsWith(".zim")) || existsSync(join(folders.index, key))) out.push([key, label]);
    }
  } catch { /* no lookup installed */ }
  return out;
}

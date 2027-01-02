// Tests for pi-agent/extensions/lookup/sources.ts: which lookup sources the scope list offers.
// Run: node --test tests/lookup_sources.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataFolder, installedSources } from "../pi-agent/extensions/lookup/sources.ts";

test("only sources with an archive or a built index are offered, and the books always", () => {
  const d = mkdtempSync(join(tmpdir(), "lk-src-"));
  try {
    const tsv = join(d, "sources.tsv");
    writeFileSync(tsv, "# key\tkind\tprefix\tlang\tlabel\nwp\twp\twikipedia_en_all\ten\tWikipedia\nddc\twp\tdevdocs_en_c_\ten\tDevDocs: C\n" +
      "ddcpp\twp\tdevdocs_en_cpp_\ten\tDevDocs: C++\nph\tse\tphysics.stackexchange.com_\ten\tPhysics SE\nbk\tbk\tbooks.xapian\tmulti\tBooks\n");
    mkdirSync(join(d, "books", "kiwix"), { recursive: true }); mkdirSync(join(d, "books", "index", "ph"), { recursive: true });
    writeFileSync(join(d, "books", "kiwix", "devdocs_en_cpp_2026-10.zim"), "");
    writeFileSync(join(d, "books", "kiwix", "wikipedia_en_all_nopic_2026-06.zim"), "");
    assert.deepEqual(installedSources(tsv, join(d, "books", "kiwix"), join(d, "books", "index")).map(([k]) => k), ["wp", "ddcpp", "ph", "bk"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("the archive and index folders are found as lookup finds them: LOOKUP_ZIMS and LOOKUP_INDEX first", () => {
  const saved = { ...process.env };
  try {
    process.env.LOOKUP_BOOKS = "/data/books"; process.env.LOOKUP_ZIMS = "/data/kiwix"; process.env.LOOKUP_INDEX = "/data/index";
    assert.equal(dataFolder("LOOKUP_ZIMS", "kiwix"), "/data/kiwix");                   // cos exports all three
    assert.equal(dataFolder("LOOKUP_INDEX", "index"), "/data/index");
    delete process.env.LOOKUP_ZIMS;
    assert.equal(dataFolder("LOOKUP_ZIMS", "kiwix"), "/data/books/kiwix");             // the books folder's own
  } finally {
    for (const k of ["LOOKUP_BOOKS", "LOOKUP_ZIMS", "LOOKUP_INDEX"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

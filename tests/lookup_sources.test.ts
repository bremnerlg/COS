// Tests for pi-agent/extensions/lookup/sources.ts: which lookup sources the scope list offers.
// Run: node --test tests/lookup_sources.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedSources } from "../pi-agent/extensions/lookup/sources.ts";

test("only sources with an archive or a built index are offered, and the books always", () => {
  const d = mkdtempSync(join(tmpdir(), "lk-src-"));
  try {
    const tsv = join(d, "sources.tsv");
    writeFileSync(tsv, "# key\tkind\tprefix\tlang\tlabel\nwp\twp\twikipedia_en_all\ten\tWikipedia\nddc\twp\tdevdocs_en_c_\ten\tDevDocs: C\n" +
      "ddcpp\twp\tdevdocs_en_cpp_\ten\tDevDocs: C++\nph\tse\tphysics.stackexchange.com_\ten\tPhysics SE\nbk\tbk\tbooks.xapian\tmulti\tBooks\n");
    mkdirSync(join(d, "books", "kiwix"), { recursive: true }); mkdirSync(join(d, "books", "index", "ph"), { recursive: true });
    writeFileSync(join(d, "books", "kiwix", "devdocs_en_cpp_2026-10.zim"), "");
    writeFileSync(join(d, "books", "kiwix", "wikipedia_en_all_nopic_2026-06.zim"), "");
    assert.deepEqual(installedSources(tsv, join(d, "books")).map(([k]) => k), ["wp", "ddcpp", "ph", "bk"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

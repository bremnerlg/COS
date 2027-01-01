// Tests for pi-agent/extensions/models/hf.ts and hardware.ts, the Hugging Face page of Options, against a fake
// Hugging Face (a fetch function, no network): the search as rows with the sort and filters first and what Hugging
// Face is asked, the filters on this computer's own memory, the token sent to Hugging Face only, a model's files with
// fit, trainable and downloaded, a download started through cos-hf (argument list, never a shell line), a downloaded
// file used at once, the watch of cos-hf's progress files, and wire() offering the page.
// Run: node --test tests/models_hf.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "models-hf-"));
process.env.HOME = home;
process.env.HF_ENDPOINT = "https://hf.test";
delete process.env.HF_TOKEN;
const hf = await import("../pi-agent/extensions/models/hf.ts");
const hw = await import("../pi-agent/extensions/models/hardware.ts");
const logic = await import("../pi-agent/extensions/models/logic.ts");

const GB = 1e9;
const SEARCH = [
  { id: "org/Small-GGUF", downloads: 3_100_000, likes: 735, gated: false, gguf: { total: 2_000_000_000, architecture: "qwen35", context_length: 262144 },
    cardData: { license: "apache-2.0", base_model: ["Qwen/Qwen3.5-2B"] } },
  { id: "org/Tiny-GGUF", downloads: 5, likes: 0, gguf: { total: 350_000_000, architecture: "qwen35" } },
  { id: "org/Huge-GGUF", downloads: 812, likes: 45_000, gated: "manual", gguf: { total: 400_000_000_000, architecture: "llama" }, cardData: {} },
];
const TREE = [
  { type: "file", path: "README.md", size: 10 },
  { type: "file", path: "Small-Q4_K_M.gguf", size: 133, lfs: { oid: "a".repeat(64), size: 1.2 * GB } },
  { type: "file", path: "mmproj-F16.gguf", size: 133, lfs: { oid: "b".repeat(64), size: 0.6 * GB } },
  { type: "file", path: "Small-imatrix.gguf", size: 133, lfs: { oid: "e".repeat(64), size: 2e6 } },
  { type: "file", path: "big/Small-F16-00002-of-00002.gguf", lfs: { oid: "c".repeat(64), size: 3 * GB } },
  { type: "file", path: "big/Small-F16-00001-of-00002.gguf", lfs: { oid: "d".repeat(64), size: 2 * GB } },
];

/** A fake Hugging Face: the requests it saw, and a fetch that answers the search, the tree and a redirect. */
function fakeHf(redirectTo = "") {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (redirectTo && url.startsWith("https://hf.test/api/models?")) return new Response("", { status: 302, headers: { location: redirectTo } });
    if (url.startsWith("https://hf.test/api/models?") || url.startsWith("https://hf.test/api/elsewhere")) return json(SEARCH);
    if (url.startsWith("https://hf.test/api/models/org/Small-GGUF/tree/main")) return json(TREE);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { seen, fetch };
}
/** A context whose dialogs answer as told, recording what they were asked. */
function fakeCtx(confirm = true, input?: string) {
  const notes: string[] = [], asked: string[] = [], status: Array<string | undefined> = [];
  return { notes, asked, status, ui: {
    notify: (m: string) => notes.push(m), confirm: async (t: string) => { asked.push(t); return confirm; },
    input: async () => input, setStatus: (_k: string, v: string | undefined) => status.push(v) } };
}
const card8 = () => ({ vramMiB: 8192, ramMiB: 32768 });
const signal = new AbortController().signal;
/** Deps for the page with a fake Hugging Face and its own folders. */
function deps(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(home, "d-"));
  const calls: Array<[string, string[]]> = [], used: string[] = [];
  let watched = 0;
  const d = { fetch: fakeHf().fetch, machine: card8, pullsDir: join(dir, "pulls"), modelsDir: join(dir, "models"),
    tokenFile: join(dir, "hf.token"), env: {}, cosHf: "/bin/cos-hf",
    exec: async (cmd: string, args: string[]) => { calls.push([cmd, args]); return { code: 0, stdout: "{}", stderr: "" }; },
    useFile: async (p: string) => { used.push(p); }, watch: () => { watched++; }, ...over };
  return { d: d as any, dir, calls, used, watched: () => watched };
}

test("fitOf puts a file on the card, in memory or nowhere, from this computer's own figures", () => {
  assert.equal(hw.fitOf(2 * GB, { vramMiB: 4096, ramMiB: 16384 }), "card");
  assert.equal(hw.fitOf(5 * GB, { vramMiB: 4096, ramMiB: 16384 }), "memory");
  assert.equal(hw.fitOf(20 * GB, { vramMiB: 4096, ramMiB: 16384 }), "no");
  assert.equal(hw.fitOf(1 * GB, { vramMiB: 0, ramMiB: 8192 }), "memory");                // CPU only: never "card"
  const m = hw.machine({ COS_TIER: "cpu" });
  assert.equal(m.vramMiB, 0);
  assert.ok(m.ramMiB > 0);
});

test("the search page: Sort and Filters first, then the models, with what Hugging Face was asked", async () => {
  const fake = fakeHf();
  const { d } = deps({ fetch: fake.fetch });
  const choices = { sort: 0, gguf: true, fits: false, trainable: false };
  const page = hf.hfPage(fakeCtx(), d, choices);
  assert.equal(page.remoteMin, 0);
  const rows = await page.remote!("qwen 2b", signal);
  assert.deepEqual(rows.map((r) => r.label), ["Sort", "Filters", "org/Small-GGUF", "org/Tiny-GGUF", "org/Huge-GGUF"]);
  assert.equal(rows[3].value, "350M · qwen35 · 5↓ · 0♥");
  assert.equal(rows[0].value, "most downloaded");
  assert.equal(rows[1].value, "GGUF");
  assert.equal(rows[2].value, "2.0B · qwen35 · 3.1M↓ · 735♥ · apache-2.0");
  assert.match(rows[2].help!, /from Qwen\/Qwen3\.5-2B · 262144 tokens of context · at 4-bit fits the graphics card · Enter: its files/);
  assert.match(rows[4].value!, /gated/);
  assert.match(rows[4].help!, /too big for this computer/);
  const url = new URL(fake.seen[0].url);
  assert.equal(url.searchParams.get("search"), "qwen 2b");
  assert.equal(url.searchParams.get("sort"), "downloads");
  assert.equal(url.searchParams.get("filter"), "gguf");
  assert.ok(url.searchParams.getAll("expand[]").includes("gguf"));
  assert.equal(fake.seen[0].headers["User-Agent"], "cos");
  assert.equal(fake.seen[0].headers.Authorization, undefined);                            // no token set

  // the sort cycles (Enter, or Tab anywhere on the page), and the remote key follows, so the search is asked again
  const before = page.remoteKey!();
  rows[0].cycle!(1);
  assert.equal(choices.sort, 1);
  assert.equal(page.keys!("\t", "standard"), true);
  assert.equal(choices.sort, 2);
  assert.equal(page.keys!("x", "standard"), false);
  assert.notEqual(page.remoteKey!(), before);
  await page.remote!("", signal);
  assert.equal(new URL(fake.seen[1].url).searchParams.get("sort"), "likes");
});

test("the filters: fits this computer and trainable hide what does not apply; GGUF off asks for every model", async () => {
  const fake = fakeHf();
  const { d } = deps({ fetch: fake.fetch });
  const choices = { sort: 0, gguf: true, fits: false, trainable: false };
  const filters = hf.filtersPage(fakeCtx(), d, choices);
  const byLabel = (label: string) => filters.rows().find((r) => r.label === label)!;
  byLabel("Fits this computer").cycle!(1);
  byLabel("GGUF files only").cycle!(1);
  assert.deepEqual(choices, { sort: 0, gguf: false, fits: true, trainable: false });
  let rows = await hf.hfPage(fakeCtx(), d, choices).remote!("", signal);
  assert.deepEqual(rows.slice(2).map((r) => r.label), ["org/Small-GGUF", "org/Tiny-GGUF"]);
  assert.equal(new URL(fake.seen[0].url).searchParams.get("filter"), null);
  choices.fits = false;
  choices.trainable = true;
  rows = await hf.hfPage(fakeCtx(), d, choices).remote!("", signal);
  assert.deepEqual(rows.slice(2).map((r) => r.label), ["org/Small-GGUF", "org/Tiny-GGUF"]);  // llama is not COS's trainer's
  d.machine = () => ({ vramMiB: 0, ramMiB: 512 });
  choices.fits = true;
  rows = await hf.hfPage(fakeCtx(), d, choices).remote!("", signal);
  assert.equal(rows[2].label, "No models match.");
});

test("the token: kept only-you-can-read, sent to Hugging Face, and never to a site a redirect points to", async () => {
  const { d, dir } = deps();
  const token = hf.filtersPage(fakeCtx(true, "hf_secret"), d, { sort: 0, gguf: true, fits: false, trainable: false }).rows()
    .find((r) => r.id === "hf:token")!;
  assert.equal(token.value, "none");
  await token.run!();
  assert.equal(readFileSync(join(dir, "hf.token"), "utf8"), "hf_secret\n");
  assert.equal(statSync(join(dir, "hf.token")).mode & 0o777, 0o600);
  assert.equal(hf.hfToken({}, join(dir, "hf.token")), "hf_secret");
  assert.equal(hf.hfToken({ HF_TOKEN: " env " }, join(dir, "hf.token")), "env");
  const own = fakeHf("https://hf.test/api/elsewhere");
  await hf.searchModels("x", { sort: 0, gguf: true, fits: false, trainable: false }, signal, { ...d, fetch: own.fetch });
  assert.deepEqual(own.seen.map((s) => s.headers.Authorization), ["Bearer hf_secret", "Bearer hf_secret"]);
  const away = fakeHf("https://evil.test/collect");
  await assert.rejects(hf.searchModels("x", { sort: 0, gguf: true, fits: false, trainable: false }, signal, { ...d, fetch: away.fetch }),
    /another site \(evil\.test\)/);
  assert.equal(away.seen.length, 1);                                                      // never sent there
});

test("a model's page: GGUF files with size, fit and trainable, a split file as one; Enter downloads or uses it", async () => {
  const t = deps();
  const m = (await hf.hfPage(fakeCtx(), t.d, { sort: 0, gguf: true, fits: false, trainable: false }).remote!("", signal))[2];
  const page = m.open!();
  assert.match(page.header!()[0], /licence apache-2\.0 · from Qwen\/Qwen3\.5-2B/);
  let rows = await page.remote!("", signal);
  assert.deepEqual(rows.map((r) => r.label), ["Small-Q4_K_M.gguf", "big/Small-F16-00001-of-00002.gguf", "Small-imatrix.gguf", "mmproj-F16.gguf"]);
  assert.equal(rows[0].value, "1.2 GB · fits the graphics card · trainable");
  assert.equal(rows[1].value, "5.0 GB · fits the graphics card · trainable");
  assert.equal(rows[2].value, "2 MB · importance matrix (quantizing data; not a model)");
  assert.equal(rows[3].value, "600 MB · vision projector (goes with a model; not a chat model)");
  assert.equal(rows[3].run, undefined);                                                   // not downloaded on its own
  assert.equal(rows[0].help, "Enter: download it (1.2 GB)");
  assert.deepEqual((await page.remote!("f16 big", signal)).map((r) => r.label), ["big/Small-F16-00001-of-00002.gguf"]);

  // Enter asks first (with the size), then starts cos-hf with an argument list
  const no = fakeCtx(false);
  await hf.modelPage(no, t.d, { id: "org/Small-GGUF" } as any).remote!("", signal).then((r) => r[0].run!());
  assert.deepEqual(t.calls, []);
  const ctx = fakeCtx(true);
  await rows[0].run!();                                                                   // its page's context confirms
  assert.deepEqual(t.calls, [["/bin/cos-hf", ["pull", "--json", "org/Small-GGUF", "Small-Q4_K_M.gguf"]]]);
  assert.equal(t.watched(), 1);

  // a download running shows its progress; a downloaded file is used at once
  mkdirSync(t.d.pullsDir, { recursive: true });
  writeFileSync(join(t.d.pullsDir, "1.json"), JSON.stringify({ id: "1", repo: "org/Small-GGUF", path: "Small-Q4_K_M.gguf", state: "running", total: 100, done: 40 }));
  rows = await hf.modelPage(ctx, t.d, { id: "org/Small-GGUF", arch: "qwen35" } as any).remote!("", signal);
  assert.match(rows[0].value!, /downloading 40%/);
  assert.match(rows[0].help!, /Enter: stop it/);
  await rows[0].run!();                                                                   // asks, then stops it
  assert.deepEqual(t.calls.at(-1), ["/bin/cos-hf", ["cancel", "1"]]);
  assert.equal(ctx.asked.at(-1), "Stop downloading Small-Q4_K_M.gguf?");
  const dest = join(t.d.modelsDir, "hf/org/Small-GGUF");
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "Small-Q4_K_M.gguf"), "x");
  assert.match(rows[0].value!, /✓ downloaded/);
  assert.equal(rows[0].help, "Enter: use it now");
  await rows[0].run!();
  assert.deepEqual(t.used, [join(dest, "Small-Q4_K_M.gguf")]);
  assert.equal(t.calls.length, 2);                                                        // the pull and the stop only
});

test("a download that cannot start says why", async () => {
  const t = deps({ exec: async () => ({ code: 1, stdout: "", stderr: "cos-hf: not enough disk space: it needs 9 GB\n" }) });
  const ctx = fakeCtx(true);
  const rows = await hf.modelPage(ctx, t.d, { id: "org/Small-GGUF", arch: "qwen35" } as any).remote!("", signal);
  await rows[0].run!();
  assert.deepEqual(ctx.notes, ["The download of Small-Q4_K_M.gguf failed: not enough disk space: it needs 9 GB"]);
  assert.equal(t.watched(), 0);
});

test("watchPulls shows a running download and, when it finishes, scans again and says so", () => {
  const dir = mkdtempSync(join(home, "pulls-"));
  const put = (state: string, done: number) => writeFileSync(join(dir, "7.json"),
    JSON.stringify({ id: "7", repo: "org/M", path: "M.gguf", state, total: 200, done, error: state === "failed" ? "gone" : "" }));
  put("done", 200);
  const ctx = fakeCtx();
  let scans = 0;
  const w = hf.watchPulls(ctx, () => scans++, dir);
  w.start();
  assert.equal(scans, 0);                                                                  // finished before COS started
  put("running", 50);
  w.start();
  assert.equal(w.chip(), "↓ 25%");
  assert.equal(ctx.status.at(-1), "↓ M.gguf 25%");
  put("done", 200);
  w.start();
  w.stop();
  assert.equal(scans, 1);
  assert.match(ctx.notes[0], /^Downloaded M\.gguf/);
  assert.equal(w.chip(), "");
  assert.equal(ctx.status.at(-1), undefined);
});

test("wire offers the Hugging Face page beside Models on this computer, and useFile switches to a downloaded file", async () => {
  const offers: any[] = [];
  let chosen: unknown;
  const handlers: Record<string, (e: any, ctx: any) => unknown> = {};
  const pi = { on: (e: string, h: any) => { handlers[e] = h; }, registerCommand: () => {}, registerProvider: () => {},
    unregisterProvider: () => {}, setModel: async (m: unknown) => { chosen = m; return true; },
    events: { emit: (_c: string, o: unknown) => offers.push(o) } };
  const path = join(home, "llm/hf/org/Small-GGUF/Small-Q4_K_M.gguf");
  const scan = () => [{ id: "found-small", name: "hf/org/Small-GGUF/Small-Q4_K_M.gguf", source: "COS's folder", path, chat: true, why: "", ctx: 4096, arch: "qwen35", mtp: false }];
  const profiles = mkdtempSync(join(home, "profiles-"));
  logic.wire(pi as any, scan as any, profiles, { pullsDir: join(home, "no-pulls") });
  await handlers.session_start({}, fakeCtx());
  assert.deepEqual(offers.map((o) => o.id), ["models.local", "models.hf", "models.server"]);
  assert.equal(offers[1].chip(), "");
  const ctx = { modelRegistry: { find: (p: string, id: string) => (p === "cos-found" || id === "found-small" ? { id } : undefined) } };
  assert.equal(await logic.useFile(pi as any, ctx, path, scan as any, profiles), true);
  assert.deepEqual(chosen, { id: "found-small" });
  assert.equal(await logic.useFile(pi as any, ctx, "/elsewhere.gguf", scan as any, profiles), false);
});

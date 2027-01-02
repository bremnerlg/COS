// lkbuild: one full pass over an archive, producing the raw material for the lookup indexes.
//
//   lkbuild se FILE.zim OUTDIR      Stack Exchange site: meta.bin, text.tsv (for embedding), dups.tsv, tags.txt
//   lkbuild wp FILE.zim OUTDIR      article archives (Wikipedia and the other MediaWiki projects, DevDocs, LibreTexts,
//                                   iFixit; style_of tells their pages apart): text.tsv (title + lead, for embedding),
//                                   inlinks.u32, alias.bin
//
// OUTDIR must be a local scratch directory; the caller moves finished files into the shared index directory.
// All binary files are little-endian and contain no paths, so they can be used on any machine.
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <fstream>
#include <iostream>
#include <mutex>
#include <set>
#include <thread>

#include "text.h"
#include "zimraw.h"

using namespace lk;
using Clock = std::chrono::steady_clock;

namespace {

struct Ref { uint32_t cluster, blob, idx; };

double secs(Clock::time_point t) { return std::chrono::duration<double>(Clock::now() - t).count(); }

unsigned n_threads() {
    const char* e = getenv("LKBUILD_THREADS");
    unsigned n = e ? unsigned(atoi(e)) : std::thread::hardware_concurrency();
    return n ? n : 4;
}

template <class F> void parallel_ranges(uint32_t n, F f) {
    unsigned T = n_threads();
    std::vector<std::thread> th;
    for (unsigned t = 0; t < T; t++)
        th.emplace_back([=] { f(t, uint32_t(uint64_t(n) * t / T), uint32_t(uint64_t(n) * (t + 1) / T)); });
    for (auto& x : th) x.join();
}

// Runs fn(thread, ref, html) for every ref, reading each cluster once.
template <class F> void for_pages(const ZimRaw& z, std::vector<Ref>& refs, F fn) {
    std::sort(refs.begin(), refs.end(), [](const Ref& a, const Ref& b) { return a.cluster != b.cluster ? a.cluster < b.cluster : a.blob < b.blob; });
    std::vector<size_t> starts;
    for (size_t i = 0; i < refs.size(); i++) if (i == 0 || refs[i].cluster != refs[i - 1].cluster) starts.push_back(i);
    starts.push_back(refs.size());
    std::atomic<size_t> next{0}, done{0}, bad{0};
    auto t0 = Clock::now();
    unsigned T = n_threads();
    std::vector<std::thread> th;
    for (unsigned t = 0; t < T; t++)
        th.emplace_back([&, t] {
            std::vector<char> buf; std::vector<uint64_t> off;
            for (;;) {
                size_t k = next++;
                if (k + 1 >= starts.size()) break;
                if (!z.cluster(refs[starts[k]].cluster, buf, off)) { bad++; continue; }
                for (size_t i = starts[k]; i < starts[k + 1]; i++) {
                    uint32_t b = refs[i].blob;
                    if (b + 1 < off.size() && off[b + 1] >= off[b]) fn(t, refs[i], sv(buf.data() + off[b], off[b + 1] - off[b]));
                }
                size_t d = ++done;
                if (d % 20000 == 0) fprintf(stderr, "  %zu / %zu clusters, %.0f s\n", d, starts.size() - 1, secs(t0));
            }
        });
    for (auto& x : th) x.join();
    fprintf(stderr, "  pass: %zu pages in %.0f s, %zu unreadable clusters\n", refs.size(), secs(t0), bad.load());
}

std::string one_line(std::string s) { for (auto& c : s) if (c == '\t' || c == '\n' || c == '\r') c = ' '; return s; }

// ------------------------------------------------------------------------------------------ Stack Exchange

#pragma pack(push, 1)
struct SeMeta {                 // 24 bytes, sorted by qid, same row order as text.tsv and the vectors
    uint32_t qid;
    int16_t score, top_answer;
    uint8_t views_log2x8, answers, year2000, flags;   // flags: 1 accepted answer, 2 links to a duplicate
    uint16_t tags[5];
    uint16_t pad;
};
#pragma pack(pop)
static_assert(sizeof(SeMeta) == 24, "SeMeta layout");

struct SeRow { SeMeta m; std::string title; std::array<std::string, 5> tags; };

int16_t clamp16(long v) { return int16_t(v < -32768 ? -32768 : v > 32767 ? 32767 : v); }

int build_se(const std::string& file, const std::string& out) {
    ZimRaw z(file);
    auto t0 = Clock::now();
    unsigned T = n_threads();
    std::vector<std::vector<Ref>> part(T);
    parallel_ranges(z.entries(), [&](unsigned t, uint32_t a, uint32_t b) {
        for (uint32_t i = a; i < b; i++) {
            Dirent d = z.dirent(i);
            if (d.redirect || d.ns != 'C' || !z.is_html(d.mime)) continue;
            if (d.path.compare(0, 10, "questions/") != 0 || d.path.size() < 11 || !isdigit(static_cast<unsigned char>(d.path[10]))) continue;
            part[t].push_back({d.cluster, d.blob, i});
        }
    });
    std::vector<Ref> refs;
    for (auto& p : part) { refs.insert(refs.end(), p.begin(), p.end()); std::vector<Ref>().swap(p); }
    fprintf(stderr, "se: %zu question pages found in %.0f s\n", refs.size(), secs(t0));

    std::vector<std::vector<SeRow>> rows(T);
    std::vector<std::string> dups(T);
    for_pages(z, refs, [&](unsigned t, const Ref&, sv h) {
        SePage p = se_parse(h, false);
        if (!p.qid) return;
        SeRow r{};
        r.m.qid = p.qid; r.m.score = clamp16(p.score);
        int best = -32768; bool acc = false;
        for (auto& a : p.answers) { best = std::max(best, a.score); acc = acc || a.accepted; }
        r.m.top_answer = p.answers.empty() ? 0 : clamp16(best);
        r.m.answers = uint8_t(std::min<size_t>(255, p.answers.size()));
        r.m.views_log2x8 = uint8_t(std::min(255.0, 8 * std::log2(1.0 + p.views)));
        int y = atoi(p.asked.substr(0, 4).c_str());
        r.m.year2000 = uint8_t(y > 2000 ? y - 2000 : 0);
        r.title = one_line(p.title);
        for (size_t i = 0; i < p.tags.size() && i < 5; i++) r.tags[i] = p.tags[i];
        // old-style duplicate notice inside the question body
        size_t x = h.find("Possible Duplicate");
        bool dup = false;
        if (x != sv::npos) {
            size_t y2 = h.find("questions/", x);
            if (y2 != sv::npos && y2 - x < 400) {
                uint32_t target = uint32_t(strtoul(std::string(h.substr(y2 + 10, 12)).c_str(), nullptr, 10));
                if (target && target != p.qid) {
                    dup = true;
                    dups[t] += r.title + "\t" + std::to_string(target) + "\t" + std::to_string(p.qid) + "\n";
                }
            }
        }
        r.m.flags = uint8_t((acc ? 1 : 0) | (dup ? 2 : 0));
        rows[t].push_back(std::move(r));
    });

    std::vector<SeRow*> all;
    for (auto& v : rows) for (auto& r : v) all.push_back(&r);
    std::sort(all.begin(), all.end(), [](const SeRow* a, const SeRow* b) { return a->m.qid < b->m.qid; });
    all.erase(std::unique(all.begin(), all.end(), [](const SeRow* a, const SeRow* b) { return a->m.qid == b->m.qid; }), all.end());

    std::unordered_map<std::string, uint32_t> tagn;
    for (auto r : all) for (auto& g : r->tags) if (!g.empty()) tagn[g]++;
    std::vector<std::pair<uint32_t, std::string>> tv;
    for (auto& k : tagn) tv.push_back({k.second, k.first});
    std::sort(tv.begin(), tv.end(), [](auto& a, auto& b) { return a.first != b.first ? a.first > b.first : a.second < b.second; });
    if (tv.size() > 65535) tv.resize(65535);
    std::unordered_map<std::string, uint16_t> tagid;
    std::ofstream tf(out + "/tags.txt");
    for (size_t i = 0; i < tv.size(); i++) { tagid[tv[i].second] = uint16_t(i + 1); tf << tv[i].second << '\t' << tv[i].first << '\n'; }

    FILE* mf = fopen((out + "/meta.bin").c_str(), "wb");
    FILE* xf = fopen((out + "/text.tsv").c_str(), "wb");
    if (!mf || !xf) { perror("output"); return 1; }
    for (auto r : all) {
        std::string tags;
        for (int i = 0; i < 5; i++) if (!r->tags[i].empty()) { auto it = tagid.find(r->tags[i]); r->m.tags[i] = it == tagid.end() ? 0 : it->second; tags += (tags.empty() ? "" : ", ") + r->tags[i]; }
        fwrite(&r->m, sizeof r->m, 1, mf);
        fprintf(xf, "%u\t%s\t%s\n", r->m.qid, tags.c_str(), r->title.c_str());
    }
    bool ok = fclose(mf) == 0 && fclose(xf) == 0;
    std::ofstream df(out + "/dups.tsv");
    for (auto& d : dups) df << d;
    std::ofstream(out + "/zim.uuid") << z.uuid() << "\n";
    fprintf(stderr, "se: %zu questions, %zu tags, total %.0f s\n", all.size(), tv.size(), secs(t0));
    return ok && df.good() ? 0 : 1;
}

// ------------------------------------------------------------------------------------------------ Wikipedia

// Sharded open-addressing counter: (alias hash, target) -> count.
class PairCounter {
public:
    struct Slot { uint64_t h; uint32_t target, count; };
    explicit PairCounter(size_t shards = 256) : s_(shards) {}
    void add(uint64_t h, uint32_t target) {
        Shard& s = s_[h >> 56 & (s_.size() - 1)];
        std::lock_guard<std::mutex> g(s.mu);
        if (s.n * 10 >= s.v.size() * 7) grow(s);
        Slot& x = find(s.v, h, target);
        if (!x.count) { x.h = h; x.target = target; s.n++; }
        x.count++;
    }
    template <class F> void each(F f) { for (auto& s : s_) for (auto& x : s.v) if (x.count) f(x); }
    size_t size() const { size_t n = 0; for (auto& s : s_) n += s.n; return n; }

private:
    struct Shard { std::mutex mu; std::vector<Slot> v; size_t n = 0; };
    static Slot& find(std::vector<Slot>& v, uint64_t h, uint32_t t) {
        size_t m = v.size() - 1, i = (h * 0x9E3779B97F4A7C15ull ^ t * 0x9E3779B1u) & m;
        while (v[i].count && !(v[i].h == h && v[i].target == t)) i = (i + 1) & m;
        return v[i];
    }
    static void grow(Shard& s) {
        std::vector<Slot> o(s.v.empty() ? 1024 : s.v.size() * 2, Slot{0, 0, 0});
        for (auto& x : s.v) if (x.count) find(o, x.h, x.target) = x;
        s.v.swap(o);
    }
    std::vector<Shard> s_;
};

#pragma pack(push, 1)
struct AliasRow { uint64_t hash; uint32_t target, count; };   // sorted by (hash, -count); count >= 1<<30: title or redirect
#pragma pack(pop)

inline int hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

std::string url_unescape(sv s) {
    std::string o;
    o.reserve(s.size());
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '%' && i + 2 < s.size()) {
            int hi = hex_digit(s[i + 1]), lo = hex_digit(s[i + 2]);
            if (hi >= 0 && lo >= 0) { o += char((hi << 4) | lo); i += 2; continue; }
        }
        o += s[i];
    }
    return o;
}

// Archives with categories list "Disambiguation pages" in <head>; others (nopic) carry no marker, so the title or the
// opening "X may refer to:" line identifies the page.
const sv DISAMBIG_CATEGORY = "isambiguation pages\"";
const sv DISAMBIG_TITLE = "(disambiguation)";
const sv DISAMBIG_LEAD = "may refer to";
const size_t DISAMBIG_LEAD_WITHIN = 200;

bool ends_with(sv s, sv tail) { return s.size() >= tail.size() && s.substr(s.size() - tail.size()) == tail; }

bool is_disambiguation(sv head, sv title, sv lead) {
    if (head.find(DISAMBIG_CATEGORY) != sv::npos) return true;
    if (ends_with(title, DISAMBIG_TITLE)) return true;
    size_t m = lead.find(DISAMBIG_LEAD);
    return m != sv::npos && m < DISAMBIG_LEAD_WITHIN;
}

// Start of the href value of the next link in h[p, stop), or npos. Both archive styles are found: maxi writes
// <a rel="mw:WikiLink" href="./Title">, nopic <a href="Title" title="...">. A link that names no article (external,
// geo:, the archive's own _mw_ files, an anchor in the page) does not resolve, and the caller skips it.
const sv HREF = " href=\"";
size_t next_link(sv h, size_t& p, size_t stop) {
    for (;;) {
        size_t a = h.find("<a ", p);
        if (a == sv::npos || a >= stop) return sv::npos;
        size_t end = h.find('>', a);
        if (end == sv::npos || end >= stop) return sv::npos;
        p = end;
        size_t at = h.substr(a, end - a).find(HREF);
        if (at != sv::npos) return a + at + HREF.size();
    }
}

// First real paragraph, references removed, at most n bytes: of the article text (mw-content-text) on a MediaWiki
// page, of the body on any other.
std::string lead_of(sv h, size_t n, bool mediawiki) {
    size_t a = h.find(mediawiki ? "id=\"mw-content-text\"" : "<body");
    if (a == sv::npos) return {};
    size_t lim = std::min(h.size(), a + 400000);
    Walker w(h, h.find('>', a) + 1, lim, true);
    w.max_passages = 40;
    w.run();
    for (auto& p : w.out) if (p.kind == "p" && p.head == "(lead)" && p.text.size() > 60) return trunc(p.text, n);
    for (auto& p : w.out) if (p.kind == "p" && p.text.size() > 60) return trunc(p.text, n);
    return {};
}

// The archive's metadata value NAME ("" when it has none).
std::string metadata(const ZimRaw& z, sv name) {
    uint32_t i = z.find('M', name);
    if (i == UINT32_MAX) return {};
    Dirent d = z.dirent(i);
    std::vector<char> buf;
    std::vector<uint64_t> off;
    if (d.redirect || !z.cluster(d.cluster, buf, off) || d.blob + 1 >= off.size() || off[d.blob + 1] < off[d.blob]) return {};
    return std::string(buf.data() + off[d.blob], off[d.blob + 1] - off[d.blob]);
}

// How an archive's pages are written, from the scraper that made it. MediaWiki (mwoffliner, and an archive that does
// not say): the articles are the pages marked ns-0, their text is in mw-content-text. LibreTexts (mindtouch2zim): each
// page index/page_N is an empty shell, its text the htmlBody of content/page_content_N.json. Any other (DevDocs, iFixit):
// every HTML page is an article, read from its body.
enum class Style { mediawiki, mindtouch, plain };
Style style_of(const ZimRaw& z) {
    std::string s = metadata(z, "Scraper");
    if (s.empty() || s.compare(0, 10, "mwoffliner") == 0) return Style::mediawiki;
    if (s.compare(0, 13, "mindtouch2zim") == 0) return Style::mindtouch;
    return Style::plain;
}


int build_wp(const std::string& file, const std::string& out) {
    ZimRaw z(file);
    auto t0 = Clock::now();
    unsigned T = n_threads();
    const uint32_t N = z.entries();
    const Style style = style_of(z);
    const bool mw = style == Style::mediawiki;
    if (!mw) fprintf(stderr, "wp: %s pages\n", style == Style::mindtouch ? "LibreTexts (text from content/page_content_N.json)" : "plain HTML (every page an article)");

    // path hash -> entry (redirects resolved), plus the list of article pages
    std::vector<std::vector<Ref>> part(T);
    std::vector<std::vector<std::pair<uint64_t, uint32_t>>> hp(T);
    std::atomic<uint32_t> redirects{0};
    parallel_ranges(N, [&](unsigned t, uint32_t a, uint32_t b) {
        for (uint32_t i = a; i < b; i++) {
            Dirent d = z.dirent(i);
            if (d.ns != 'C') continue;
            uint32_t tgt = i;
            if (d.redirect) {
                redirects++;
                tgt = d.target;
                for (int k = 0; k < 4; k++) { if (tgt >= N) break; Dirent e = z.dirent(tgt); if (!e.redirect) break; tgt = e.target; }
                if (tgt >= N) continue;
                Dirent e = z.dirent(tgt);
                if (e.redirect || !z.is_html(e.mime)) continue;
            } else {
                if (!z.is_html(d.mime)) continue;
                if (style == Style::mindtouch) {                 // the shell is the article; its text is read from the JSON
                    if (d.path.compare(0, 11, "index/page_") == 0) {
                        uint32_t j = z.find('C', "content/page_content_" + std::string(d.path.substr(11)) + ".json");
                        if (j != UINT32_MAX) { Dirent e = z.dirent(j); if (!e.redirect) part[t].push_back({e.cluster, e.blob, i}); }
                    }
                } else part[t].push_back({d.cluster, d.blob, i});
            }
            hp[t].push_back({hash64(d.path), tgt});
        }
    });
    std::vector<Ref> refs;
    for (auto& p : part) { refs.insert(refs.end(), p.begin(), p.end()); std::vector<Ref>().swap(p); }
    size_t np = 0;
    for (auto& v : hp) np += v.size();
    size_t cap = 1;
    while (cap < np * 10 / 6) cap <<= 1;
    std::vector<std::pair<uint64_t, uint32_t>> map(cap, {0, UINT32_MAX});
    for (auto& v : hp) { for (auto& e : v) { size_t i = e.first & (cap - 1); while (map[i].second != UINT32_MAX && map[i].first != e.first) i = (i + 1) & (cap - 1); map[i] = e; } std::vector<std::pair<uint64_t, uint32_t>>().swap(v); }
    auto resolve = [&](sv path) -> uint32_t {
        uint64_t h = hash64(path);
        size_t i = h & (cap - 1);
        while (map[i].second != UINT32_MAX) { if (map[i].first == h) return map[i].second; i = (i + 1) & (cap - 1); }
        return UINT32_MAX;
    };
    fprintf(stderr, "wp: %zu html pages, %u redirects, path table %zu entries, %.0f s\n", refs.size(), redirects.load(), np, secs(t0));

    std::vector<std::atomic<uint32_t>> inlinks(N);
    for (auto& x : inlinks) x.store(0, std::memory_order_relaxed);
    PairCounter pairs;
    std::vector<std::string> text(T);
    std::vector<FILE*> tf(T);
    for (unsigned t = 0; t < T; t++) {
        tf[t] = fopen((out + "/text." + std::to_string(t)).c_str(), "wb");
        if (!tf[t]) { perror("output"); return 1; }
    }
    std::atomic<size_t> articles{0}, disamb{0};
    std::vector<std::vector<uint32_t>> art(T);

    for_pages(z, refs, [&](unsigned t, const Ref& r, sv blob) {
        std::string body;
        if (style == Style::mindtouch) body = mindtouch_html(blob);
        sv h = style == Style::mindtouch ? sv(body) : blob;
        size_t bo = h.find("<body");
        if (bo == sv::npos) return;
        sv bt = h.substr(bo, h.find('>', bo) - bo);
        if (mw && bt.find(" ns-0 ") == sv::npos) return;
        articles++;
        art[t].push_back(r.idx);
        Dirent d = z.dirent(r.idx);
        std::string lead = lead_of(h, 520, mw);
        bool dis = mw && is_disambiguation(h.substr(0, bo), d.title, lead);
        if (dis) disamb++;
        text[t] += std::to_string(r.idx); text[t] += dis ? "\tD\t" : "\tA\t";
        text[t] += one_line(std::string(d.title)); text[t] += '\t'; text[t] += one_line(lead); text[t] += '\n';
        if (text[t].size() > (8u << 20)) { fwrite(text[t].data(), 1, text[t].size(), tf[t]); text[t].clear(); }

        // links before the navigation boxes
        size_t stop = h.find("class=\"navbox", bo);
        if (stop == sv::npos) stop = h.size();
        static thread_local std::vector<uint32_t> seen;
        seen.clear();
        for (size_t p = bo;;) {
            size_t s = next_link(h, p, stop);
            if (s == sv::npos) break;
            size_t e = h.find('"', s);
            if (e == sv::npos) break;
            size_t g = h.find('>', e), q = g == sv::npos ? sv::npos : h.find("</a>", g);
            if (q == sv::npos) break;
            p = q + 4;
            sv href = h.substr(s, e - s);
            if (href.compare(0, 2, "./") == 0) href = href.substr(2);
            size_t frag = href.find('#');
            if (frag != sv::npos) href = href.substr(0, frag);
            if (href.empty() || q - g > 400) continue;
            std::string path = unescape(url_unescape(href));
            uint32_t tgt = resolve(path);
            if (tgt == UINT32_MAX || tgt == r.idx) continue;
            seen.push_back(tgt);
            std::string anchor;                                     // visible text of the link
            for (size_t i = g + 1; i < q;) { if (h[i] == '<') { size_t k = h.find('>', i); if (k == sv::npos || k >= q) break; i = k + 1; } else { size_t k = h.find('<', i); if (k == sv::npos || k > q) k = q; add_text(anchor, h.substr(i, k - i), false); i = k; } }
            std::string key = alias_norm(anchor);
            if (key.size() < 2 || key.size() > 90) continue;
            if (key == alias_norm(z.dirent(tgt).title)) continue;    // plain title: covered by the title table
            pairs.add(hash64(key), tgt);
        }
        std::sort(seen.begin(), seen.end());
        seen.erase(std::unique(seen.begin(), seen.end()), seen.end());
        for (uint32_t x : seen) inlinks[x].fetch_add(1, std::memory_order_relaxed);
    });
    for (unsigned t = 0; t < T; t++) { fwrite(text[t].data(), 1, text[t].size(), tf[t]); fclose(tf[t]); }
    fprintf(stderr, "wp: %zu articles (%zu disambiguation), %zu distinct anchor pairs, %.0f s\n", articles.load(), disamb.load(), pairs.size(), secs(t0));

    // text.tsv in entry order
    {
        struct L { uint32_t idx; std::string line; };
        std::vector<L> all;
        for (unsigned t = 0; t < T; t++) {
            std::string fn = out + "/text." + std::to_string(t);
            std::ifstream f(fn);
            std::string l;
            while (std::getline(f, l)) all.push_back({uint32_t(strtoul(l.c_str(), nullptr, 10)), l});
            f.close();
            unlink(fn.c_str());
        }
        std::sort(all.begin(), all.end(), [](const L& a, const L& b) { return a.idx < b.idx; });
        std::ofstream o(out + "/text.tsv");
        for (auto& x : all) o << x.line << '\n';
    }
    {
        FILE* f = fopen((out + "/inlinks.u32").c_str(), "wb");
        if (!f) { perror("output"); return 1; }
        std::vector<uint32_t> v(N);
        for (uint32_t i = 0; i < N; i++) v[i] = inlinks[i].load(std::memory_order_relaxed);
        fwrite(v.data(), 4, N, f);
        fclose(f);
    }
    // alias table: anchors used at least twice, plus every title and redirect of an article
    std::vector<AliasRow> rows;
    pairs.each([&](const PairCounter::Slot& s) { if (s.count >= 2) rows.push_back({s.h, s.target, s.count}); });
    size_t anchors = rows.size();
    std::vector<uint8_t> is_article(N, 0);
    for (auto& v : art) for (uint32_t i : v) is_article[i] = 1;
    std::vector<std::vector<AliasRow>> tr(T);
    parallel_ranges(N, [&](unsigned t, uint32_t a, uint32_t b) {
        for (uint32_t i = a; i < b; i++) {
            Dirent d = z.dirent(i);
            if (d.ns != 'C') continue;
            uint32_t tgt = i;
            if (d.redirect) { tgt = d.target; for (int k = 0; k < 4 && tgt < N; k++) { Dirent e = z.dirent(tgt); if (!e.redirect) break; tgt = e.target; } }
            if (tgt >= N || !is_article[tgt]) continue;
            std::string key = alias_norm(d.title);
            if (key.empty() || key.size() > 120) continue;
            tr[t].push_back({hash64(key), tgt, (1u << 30) + (d.redirect ? 0 : 1)});
        }
    });
    for (auto& v : tr) rows.insert(rows.end(), v.begin(), v.end());
    std::sort(rows.begin(), rows.end(), [](const AliasRow& a, const AliasRow& b) { return a.hash != b.hash ? a.hash < b.hash : a.target != b.target ? a.target < b.target : a.count > b.count; });
    rows.erase(std::unique(rows.begin(), rows.end(), [](const AliasRow& a, const AliasRow& b) { return a.hash == b.hash && a.target == b.target; }), rows.end());
    FILE* f = fopen((out + "/alias.bin").c_str(), "wb");
    if (!f) { perror("output"); return 1; }
    fwrite(rows.data(), sizeof(AliasRow), rows.size(), f);
    bool ok = fclose(f) == 0;
    std::ofstream(out + "/zim.uuid") << z.uuid() << "\n";
    fprintf(stderr, "wp: alias table %zu rows (%zu from anchors), total %.0f s\n", rows.size(), anchors, secs(t0));
    return ok ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 4) { std::cerr << "usage: lkbuild se|wp FILE.zim OUTDIR\n"; return 2; }
    try {
        std::string m = argv[1];
        if (m == "se") return build_se(argv[2], argv[3]);
        if (m == "wp") return build_wp(argv[2], argv[3]);
        std::cerr << "unknown mode " << m << "\n";
    } catch (const std::exception& e) {
        std::cerr << "lkbuild: " << e.what() << "\n";
    }
    return 1;
}

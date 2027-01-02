// lookupd: read-only retrieval daemon for the lookup system (keyword search, aliases, 1-bit dense scan, passages).
//
//   lookupd --sources sources.tsv --zim-dir DIR --index-dir DIR --socket PATH [--idle MINUTES]
//
// Protocol: one request per line, fields separated by tabs; one JSON object per line as reply. A connection may
// carry any number of requests. Requests (S = source key from sources.tsv):
//   status
//   search S ft|title K K1 B AND|OR MAXTERMS QUERY     BM25 over the archive's own index
//   alias  S MAXPER TEXT                                titles, redirects and link anchors occurring in TEXT
//   dense  S K LAMBDA HEXFLOATS                         1-bit scan; LAMBDA weights log10(1+votes) (Stack Exchange)
//   snip   S QUERY PATH...                              title + short text of pages, for reranking
//   pass   S LIMIT PERPAGE QUERY PATH...                structured passages, prefiltered by query overlap
//   open   S PATH FROM COUNT                            passages of one page in order
// For the books source, "ft" in search is replaced by a language code (en, es, de, fr, pt) and paths are DOC/PAGE.
// The daemon never writes to the archives or indexes and never runs a model.
#include <signal.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <xapian.h>
#include <zim/archive.h>
#include <zim/item.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <sstream>
#include <thread>

#include "books.h"
#include "pagecache.h"
#include "text.h"
#include "zimraw.h"

using namespace lk;
using Clock = std::chrono::steady_clock;

namespace {

std::atomic<int64_t> last_request{0};
std::atomic<int> active{0};

int64_t now_s() { return std::chrono::duration_cast<std::chrono::seconds>(Clock::now().time_since_epoch()).count(); }
double ms_since(Clock::time_point t) { return std::chrono::duration<double, std::milli>(Clock::now() - t).count(); }

struct Map {                                             // read-only mapped file
    const uint8_t* p = nullptr;
    size_t n = 0;
    bool open(const std::string& f) {
        int fd = ::open(f.c_str(), O_RDONLY);
        if (fd < 0) return false;
        struct stat st {};
        fstat(fd, &st);
        n = size_t(st.st_size);
        if (n) { void* q = mmap(nullptr, n, PROT_READ, MAP_SHARED, fd, 0); p = q == MAP_FAILED ? nullptr : static_cast<const uint8_t*>(q); }
        ::close(fd);
        return p != nullptr;
    }
};

#pragma pack(push, 1)
struct SeMeta { uint32_t qid; int16_t score, top_answer; uint8_t views_log2x8, answers, year2000, flags; uint16_t tags[5]; uint16_t pad; };
struct AliasRow { uint64_t hash; uint32_t target, count; };
#pragma pack(pop)

constexpr int DIM = 384, WORDS = DIM / 64, BYTES = DIM / 8;

struct Source {
    std::string key, kind, file, uuid, lang, date;
    std::unique_ptr<zim::Archive> zim;
    uint64_t ft_off = 0, title_off = 0;
    Map meta, alias, inlinks, vec, ids, bonus;
    std::vector<float> mean;
    std::vector<std::string> tags;
    std::string note;
    size_t rows() const { return vec.p ? vec.n / BYTES : 0; }
    bool se() const { return kind == "se"; }
    bool bk() const { return kind == "bk"; }
    struct Doc { std::string title, file, lang, cls; int dup = 0; };
    std::map<int, Doc> docs;                             // books
};

std::map<std::string, std::unique_ptr<Source>> sources;

std::vector<std::string> split(const std::string& s, char d) {
    std::vector<std::string> o;
    size_t a = 0;
    for (;;) { size_t b = s.find(d, a); o.push_back(s.substr(a, b == std::string::npos ? b : b - a)); if (b == std::string::npos) return o; a = b + 1; }
}

// ------------------------------------------------------------------------------------------------ loading

std::string newest(const std::string& dir, const std::string& prefix) {
    std::string best;
    if (DIR* d = opendir(dir.c_str())) {
        while (dirent* e = readdir(d)) {
            std::string n = e->d_name;
            if (n.compare(0, prefix.size(), prefix) == 0 && n.size() > 4 && n.compare(n.size() - 4, 4, ".zim") == 0 && n > best) best = n;
        }
        closedir(d);
    }
    return best.empty() ? best : dir + "/" + best;
}

std::string first_line(const std::string& f) { std::ifstream i(f); std::string l; std::getline(i, l); return l; }

void load(const std::string& line, const std::string& zim_dir, const std::string& index_dir) {
    auto f = split(line, '\t');
    if (f.size() < 4) return;
    auto s = std::make_unique<Source>();
    s->key = f[0]; s->kind = f[1]; s->lang = f[3];
    if (s->bk()) {
        std::string dir = index_dir + "/" + s->key;
        s->file = dir + "/books.xapian";
        if (access(s->file.c_str(), R_OK) != 0) { std::cerr << "source " << s->key << ": no index yet\n"; return; }
        std::ifstream df(dir + "/docs.tsv");
        for (std::string l; std::getline(df, l);) { auto x = fields(l); if (x.size() >= 8) s->docs[atoi(x[0].c_str())] = {x[1], x[2], x[4], x[5], atoi(x[7].c_str())}; }
        std::ifstream mf(dir + "/mean.f32", std::ios::binary);
        std::vector<float> m(DIM);
        if (mf.read(reinterpret_cast<char*>(m.data()), DIM * 4) && s->vec.open(dir + "/vec1.bin") && s->ids.open(dir + "/ids.u32") && s->ids.n / 4 == s->vec.n / BYTES) s->mean = m;
        else { s->vec.p = nullptr; s->note = "keyword only (no vectors)"; }
        sources[s->key] = std::move(s);
        return;
    }
    s->file = newest(zim_dir, f[2]);
    if (s->file.empty()) { std::cerr << "source " << s->key << ": no archive matching " << f[2] << "*.zim\n"; return; }
    s->zim = std::make_unique<zim::Archive>(s->file);
    try { s->date = s->zim->getMetadata("Date"); } catch (...) {}
    {
        ZimRaw z(s->file);
        s->uuid = z.uuid();
        for (auto which : {"fulltext/xapian", "title/xapian"}) {
            uint32_t i = z.find('X', which);
            if (i == UINT32_MAX) continue;
            auto d = z.dirent(i);
            (which[0] == 'f' ? s->ft_off : s->title_off) = z.raw_offset(d.cluster, d.blob);
        }
    }
    std::string dir = index_dir + "/" + s->key;
    std::string u = first_line(dir + "/zim.uuid");
    if (u.empty()) s->note = "no sidecar index";
    else if (u != s->uuid) s->note = "sidecar index belongs to another archive version (rebuild needed)";
    else {
        s->meta.open(dir + "/meta.bin");
        std::ifstream tf(dir + "/tags.txt");
        for (std::string l; std::getline(tf, l);) s->tags.push_back(l.substr(0, l.find('\t')));
        s->alias.open(dir + "/alias.bin");
        s->inlinks.open(dir + "/inlinks.u32");
        std::ifstream mf(dir + "/mean.f32", std::ios::binary);
        std::vector<float> m(DIM);
        if (mf.read(reinterpret_cast<char*>(m.data()), DIM * 4) && s->vec.open(dir + "/vec1.bin") && s->ids.open(dir + "/ids.u32") &&
            s->ids.n / 4 == s->vec.n / BYTES) { s->mean = m; s->bonus.open(dir + "/bonus.u8"); }
        else { s->vec.p = nullptr; s->note = "keyword only (no vectors)"; }
    }
    sources[s->key] = std::move(s);
}

// ------------------------------------------------------------------------------------------- per-thread state

struct Handles {
    std::map<std::string, std::unique_ptr<Xapian::Database>> db;
    Xapian::Stem stem{"english"};
    Xapian::SimpleStopper stop;
    Handles() {
        for (auto w : {"a", "an", "the", "is", "are", "was", "were", "of", "to", "in", "on", "for", "and", "or", "by", "that", "this", "it",
                       "what", "who", "which", "when", "where", "why", "how", "do", "does", "did", "with", "from", "be", "as", "at", "you",
                       "your", "my", "i", "can", "there", "has", "have", "had", "its", "than", "into", "about", "would", "should"}) stop.add(w);
    }
    Xapian::Database* get(const Source& s, bool title) {
        if (s.bk()) {
            auto& d = db[s.key];
            if (!d) d = std::make_unique<Xapian::Database>(s.file);
            return d.get();
        }
        uint64_t off = title ? s.title_off : s.ft_off;
        if (!off) return nullptr;
        auto& d = db[s.key + (title ? "/t" : "/f")];
        if (!d) {
            int fd = open(s.file.c_str(), O_RDONLY);
            if (fd < 0) return nullptr;
            lseek(fd, off_t(off), SEEK_SET);
            d = std::make_unique<Xapian::Database>(fd);              // takes ownership of fd
        }
        return d.get();
    }
};
Handles& handles() { static thread_local Handles h; return h; }

struct Term { std::string t; Xapian::doccount df; double idf; unsigned wqf; };

std::vector<Term> query_terms(const Source& s, bool title, sv text, size_t max_terms) {
    Handles& h = handles();
    Xapian::Database* db = h.get(s, title);
    std::vector<Term> v;
    if (!db) return v;
    std::map<std::string, size_t> seen;
    double n = std::max<double>(1, db->get_doccount());
    for (auto& w : words(text)) {
        if (h.stop(w)) continue;
        std::string t = h.stem(w);
        auto it = seen.find(t);
        if (it != seen.end()) { if (it->second != SIZE_MAX) v[it->second].wqf++; continue; }
        Xapian::doccount df = db->get_termfreq(t);
        seen[t] = df ? v.size() : SIZE_MAX;
        if (df) v.push_back({t, df, std::log(n / df), 1});
    }
    if (max_terms && v.size() > max_terms) {                          // keep the most specific terms
        std::stable_sort(v.begin(), v.end(), [](const Term& a, const Term& b) { return a.idf * a.wqf > b.idf * b.wqf; });
        v.resize(max_terms);
    }
    return v;
}

// ------------------------------------------------------------------------------------------------- records

bool wp_ok(sv p) {
    static const char* bad[] = {"Category:", "Portal:", "Template:", "Wikipedia:", "Help:", "Draft:", "File:", "User:", "Module:", "Talk:", "MediaWiki:", "Book:", "TimedText:", "_assets_"};
    for (auto b : bad) if (p.compare(0, strlen(b), b) == 0) return false;
    return true;
}

uint32_t se_qid(sv p) {
    if (p.compare(0, 10, "questions/") != 0 || p.size() < 11 || !isdigit(static_cast<unsigned char>(p[10]))) return 0;
    return uint32_t(strtoul(std::string(p.substr(10, 12)).c_str(), nullptr, 10));
}

const SeMeta* se_meta(const Source& s, uint32_t qid) {
    if (!s.meta.p) return nullptr;
    auto b = reinterpret_cast<const SeMeta*>(s.meta.p), e = b + s.meta.n / sizeof(SeMeta);
    auto it = std::lower_bound(b, e, qid, [](const SeMeta& m, uint32_t q) { return m.qid < q; });
    return it != e && it->qid == qid ? it : nullptr;
}

uint32_t inlinks(const Source& s, uint32_t idx) {
    if (!s.inlinks.p || size_t(idx) * 4 + 4 > s.inlinks.n) return 0;
    uint32_t v;
    memcpy(&v, s.inlinks.p + size_t(idx) * 4, 4);
    return v;
}

void put_num(std::string& o, double v, const char* f = "%.4g") { char b[40]; snprintf(b, sizeof b, f, v); o += b; }

// {"p":..,"t":..,"w":.., votes/links}
void put_hit(std::string& o, const Source& s, const std::string& path, const std::string& title, double w, uint32_t idx) {
    o += "{\"p\":"; js(o, path); o += ",\"t\":"; js(o, title); o += ",\"w\":"; put_num(o, w);
    if (s.se()) {
        if (auto m = se_meta(s, se_qid(path))) {
            char b[160];
            snprintf(b, sizeof b, ",\"s\":%d,\"ta\":%d,\"n\":%d,\"v\":%d,\"y\":%d,\"ac\":%d", m->score, m->top_answer, m->answers,
                     int(std::exp2(m->views_log2x8 / 8.0)), m->year2000 ? 2000 + m->year2000 : 0, m->flags & 1);
            o += b;
            std::string tg;
            for (uint16_t t : m->tags) if (t && t <= s.tags.size()) tg += (tg.empty() ? "" : ", ") + s.tags[t - 1u];
            o += ",\"g\":"; js(o, tg);
        }
    } else if (idx != UINT32_MAX) { o += ",\"l\":" + std::to_string(inlinks(s, idx)); }
    o += "}";
}

// ---------------------------------------------------------------------------------------------- operations

struct Chunk { int doc = 0, page = 0, part = 0; std::string kind, head, text; };

Chunk chunk_of(const std::string& data) {
    auto x = fields(data);
    Chunk c;
    if (x.size() >= 6) { c.doc = atoi(x[0].c_str()); c.page = atoi(x[1].c_str()); c.part = atoi(x[2].c_str()); c.kind = x[3]; c.head = x[4]; c.text = unescape_nl(x[5]); }
    return c;
}

std::string book_title(const Source& s, int doc, int page) {
    auto it = s.docs.find(doc);
    if (it == s.docs.end()) return "?";
    const std::string& f = it->second.file;
    bool pdf = f.size() > 4 && (f.compare(f.size() - 4, 4, ".pdf") == 0 || f.compare(f.size() - 4, 4, ".PDF") == 0);
    return it->second.title + (pdf ? ", PDF p." : ", section ") + std::to_string(page);
}

void put_book_hit(std::string& o, const Source& s, const Chunk& c, double w) {
    o += "{\"p\":"; js(o, std::to_string(c.doc) + "/" + std::to_string(c.page)); o += ",\"t\":"; js(o, book_title(s, c.doc, c.page));
    o += ",\"w\":"; put_num(o, w);
    auto it = s.docs.find(c.doc);
    if (it != s.docs.end()) { o += ",\"cls\":"; js(o, it->second.cls); o += ",\"lang\":"; js(o, it->second.lang); }
    o += "}";
}

// Terms of a book query: stems for one language, raw identifiers, and quoted phrases.
std::string book_search(Source& s, const std::vector<std::string>& f) {
    auto t0 = Clock::now();
    Handles& h = handles();
    std::string lang = f[2], text = f[8];
    size_t k = size_t(std::min(500, atoi(f[3].c_str()))), max_terms = size_t(atoi(f[7].c_str()));
    Xapian::Database* db = h.get(s, false);
    Xapian::Stem stem(stem_name(lang));
    std::string pre = lang_prefix(lang);
    std::map<std::string, unsigned> tf;
    std::vector<Xapian::Query> must;
    for (size_t a = 0; (a = text.find('"', a)) != std::string::npos;) {                // "exact phrase"
        size_t e = text.find('"', a + 1);
        if (e == std::string::npos) break;
        std::vector<std::string> ph;
        for (auto& w : words(sv(text).substr(a + 1, e - a - 1))) ph.push_back(pre + stem(w));
        if (ph.size() > 1) must.push_back(Xapian::Query(Xapian::Query::OP_PHRASE, ph.begin(), ph.end(), unsigned(ph.size())));
        else if (ph.size() == 1) tf[ph[0]] += 2;                                      // a one-word quoted term still searches
        text[a] = text[e] = ' ';
        a = e + 1;
    }
    for (auto& w : words(text)) {
        if (lang == "en" && h.stop(w)) continue;
        if (is_identifier(w)) { tf["R" + w] += 2; for (auto& p : parts_of(w)) tf[pre + stem(p)]++; }
        tf[pre + stem(w)]++;
    }
    struct Q { std::string t; unsigned wqf; double v; };
    std::vector<Q> qs;
    double n = std::max<double>(1, db->get_doccount());
    for (auto& x : tf) { auto df = db->get_termfreq(x.first); if (df) qs.push_back({x.first, x.second, std::log(n / df) * x.second}); }
    if (max_terms && qs.size() > max_terms) { std::stable_sort(qs.begin(), qs.end(), [](auto& a, auto& b) { return a.v > b.v; }); qs.resize(max_terms); }
    std::string o = "{\"hits\":[";
    if (!qs.empty() || !must.empty()) {
        std::vector<Xapian::Query> q;
        for (auto& x : qs) q.emplace_back(x.t, x.wqf);
        Xapian::Query all(Xapian::Query::OP_OR, q.begin(), q.end());
        if (!must.empty()) all = Xapian::Query(Xapian::Query::OP_AND_MAYBE, Xapian::Query(Xapian::Query::OP_AND, must.begin(), must.end()), all);
        Xapian::Enquire e(*db);
        e.set_weighting_scheme(Xapian::BM25Weight(atof(f[4].c_str()), 0, 1, atof(f[5].c_str()), 0.5));
        e.set_query(all);
        e.set_time_limit(4.0);
        Xapian::MSet m = e.get_mset(0, Xapian::doccount(k * 3));
        std::set<std::string> seen;
        for (auto i = m.begin(); i != m.end() && seen.size() < k; ++i) {
            Chunk c = chunk_of(i.get_document().get_data());
            if (!seen.insert(std::to_string(c.doc) + "/" + std::to_string(c.page)).second) continue;
            if (o.back() != '[') o += ",";
            put_book_hit(o, s, c, i.get_weight());
        }
    }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

struct BookPage { std::string path; std::vector<Chunk> chunks; };
struct Loaded { std::string path, title; std::vector<Passage> ps; SePage se; bool creative = false; size_t html_size = 0; };

constexpr size_t PAGE_CACHE_MAX_ENTRIES = 512;
constexpr size_t PAGE_CACHE_MAX_BYTES = 128u << 20;
static LruCache<Loaded> page_cache(PAGE_CACHE_MAX_ENTRIES, PAGE_CACHE_MAX_BYTES);
static LruCache<BookPage> book_cache(PAGE_CACHE_MAX_ENTRIES, PAGE_CACHE_MAX_BYTES / 2);

static size_t page_bytes(const Loaded& l) {
    size_t n = l.path.size() + l.title.size() + 256;
    for (auto& p : l.ps) n += p.kind.size() + p.head.size() + p.text.size() + 64;
    n += l.se.title.size() + l.se.asked.size() + l.se.active.size();
    for (auto& t : l.se.tags) n += t.size() + 8;
    for (auto& a : l.se.answers) n += a.date.size() + a.edited.size() + 32;
    return n;
}
static size_t book_bytes(const BookPage& b) {
    size_t n = b.path.size() + 64;
    for (auto& c : b.chunks) n += c.kind.size() + c.head.size() + c.text.size() + 48;
    return n;
}
// All chunks of one page, in order.
std::vector<Chunk> book_page_uncached(Source& s, const std::string& path) {
    Xapian::Database* db = handles().get(s, false);
    std::vector<Chunk> v;
    std::string term = "Q" + path;
    for (auto i = db->postlist_begin(term); i != db->postlist_end(term); ++i) v.push_back(chunk_of(db->get_document(*i).get_data()));
    std::sort(v.begin(), v.end(), [](const Chunk& a, const Chunk& c) { return a.part < c.part; });
    return v;
}

std::vector<Chunk> book_page(Source& s, const std::string& path) {
    std::string key = s.key;
    key += '\0';
    key += path;
    if (auto hit = book_cache.get(key)) return hit->chunks;
    auto b = std::make_shared<BookPage>();
    b->path = path;
    b->chunks = book_page_uncached(s, path);
    book_cache.put(key, b, book_bytes(*b));
    return b->chunks;
}

void put_book_passage(std::string& o, const Source& s, const std::string& path, const Chunk& c, double ov) {
    o += "{\"p\":"; js(o, path); o += ",\"t\":"; js(o, book_title(s, c.doc, c.page)); o += ",\"k\":"; js(o, c.kind == "table" ? "table" : "p");
    o += ",\"h\":"; js(o, c.head); o += ",\"x\":"; js(o, c.text); o += ",\"i\":" + std::to_string(c.part) + ",\"g\":0,\"o\":"; put_num(o, ov);
    auto it = s.docs.find(c.doc);
    if (it != s.docs.end()) { o += ",\"cls\":"; js(o, it->second.cls); o += ",\"lang\":"; js(o, it->second.lang); o += ",\"dup\":" + std::to_string(it->second.dup); }
    o += "}";
}

struct TermSet { std::unordered_map<std::string, double> idf; };

double book_overlap(const TermSet& t, sv text, Xapian::Stem& stem) {
    std::unordered_map<std::string, int> tf;
    size_t n = 0;
    for (auto& w : words(text)) { n++; std::string x = stem(w); if (t.idf.count(x)) tf[x]++; for (auto& p : parts_of(w)) { std::string y = stem(p); if (t.idf.count(y)) tf[y]++; } }
    double v = 0;
    for (auto& k : tf) v += t.idf.at(k.first) * (k.second * 2.0 / (k.second + 1.0));
    return v / (1 + 0.12 * std::log(1.0 + double(n) / 25));
}

TermSet book_terms(Source& s, sv q) {
    Handles& h = handles();
    Xapian::Database* db = h.get(s, false);
    TermSet t;
    double n = std::max<double>(1, db->get_doccount());
    auto qwords = words(q);
    for (auto lang : {"en", "es", "de", "fr", "pt"}) {
        Xapian::Stem stem(stem_name(lang));
        for (auto& w : qwords) {
            if (h.stop(w)) continue;
            auto add = [&](const std::string& x) { std::string st = stem(x); auto df = db->get_termfreq(lang_prefix(lang) + st); if (df) { double v = std::log(n / df); auto& r = t.idf[st]; r = std::max(r, v); } };
            add(w);
            for (auto& p : parts_of(w)) add(p);
        }
    }
    return t;
}

std::string book_lang(const Source& s, const std::string& path) { auto it = s.docs.find(atoi(path.c_str())); return it == s.docs.end() ? "en" : it->second.lang; }

std::string book_snip(Source& s, const std::vector<std::string>& f) {
    auto t0 = Clock::now();
    TermSet ts = book_terms(s, f[2]);
    std::string o = "{\"pages\":[";
    for (size_t i = 3; i < f.size(); i++) {
        auto v = book_page(s, f[i]);
        if (v.empty()) continue;
        Xapian::Stem stem(stem_name(book_lang(s, f[i])));
        size_t best = 0;
        double bs = -1;
        for (size_t j = 0; j < v.size(); j++) { double x = book_overlap(ts, v[j].text, stem); if (x > bs) { bs = x; best = j; } }
        if (o.back() != '[') o += ",";
        o += "{\"p\":"; js(o, f[i]); o += ",\"t\":"; js(o, book_title(s, v[0].doc, v[0].page));
        o += ",\"x\":"; js(o, (v[best].head.empty() ? "" : v[best].head + ": ") + trunc(v[best].text, 900)); o += ",\"z\":" + std::to_string(v.size()) + "}";
    }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

std::string book_pass(Source& s, const std::vector<std::string>& f) {
    auto t0 = Clock::now();
    size_t limit = size_t(atoi(f[2].c_str()));
    TermSet ts = book_terms(s, f[4]);
    struct E { double v; std::string path; Chunk c; };
    std::vector<E> all;
    for (size_t i = 5; i < f.size(); i++) {
        Xapian::Stem stem(stem_name(book_lang(s, f[i])));
        for (auto& c : book_page(s, f[i])) all.push_back({book_overlap(ts, c.text, stem) + 0.35 * book_overlap(ts, c.head, stem), f[i], c});
        // a sentence often runs on to the next page
        auto x = fields(f[i], '/');
        if (x.size() == 2) { std::string nx = x[0] + "/" + std::to_string(atoi(x[1].c_str()) + 1); auto v = book_page(s, nx); if (!v.empty()) all.push_back({book_overlap(ts, v[0].text, stem) - 1.0, nx, v[0]}); }
    }
    {                                                                  // a chunk reached twice (as a page and as a next page) counts once, at its best score
        std::map<std::pair<std::string, int>, size_t> at;
        std::vector<E> uniq;
        for (auto& e : all) {
            auto r = at.emplace(std::make_pair(e.path, e.c.part), uniq.size());
            if (r.second) uniq.push_back(e);
            else if (e.v > uniq[r.first->second].v) uniq[r.first->second] = e;
        }
        all.swap(uniq);
    }
    std::stable_sort(all.begin(), all.end(), [](const E& a, const E& b) { return a.v > b.v; });
    if (all.size() > limit) all.resize(limit);
    std::string o = "{\"pass\":[";
    for (auto& e : all) { if (o.back() != '[') o += ","; put_book_passage(o, s, e.path, e.c, e.v); }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

std::string book_open(Source& s, const std::vector<std::string>& f) {
    auto x = fields(f[2], '/');
    int page = x.size() > 1 ? atoi(x[1].c_str()) : 1;
    size_t from = size_t(std::max(0, atoi(f[3].c_str()))), n = size_t(std::max(1, atoi(f[4].c_str())));
    std::string o, first;
    size_t count = 0, total = 0;
    for (int pg = page; pg < page + 6 && count < n; pg++) {                              // reads on into the next pages
        std::string path = x[0] + "/" + std::to_string(pg);
        auto v = book_page(s, path);
        if (pg == page) { total = v.size(); }
        for (auto& c : v) { if (pg == page && size_t(c.part) < from) continue; if (count++ >= n) break; if (!o.empty()) o += ","; put_book_passage(o, s, path, c, 0); }
    }
    std::string r = "{\"total\":" + std::to_string(total) + ",\"title\":";
    js(r, book_title(s, atoi(x[0].c_str()), page)); r += ",\"path\":"; js(r, f[2]);
    auto it = s.docs.find(atoi(x[0].c_str()));
    if (it != s.docs.end()) { r += ",\"file\":"; js(r, it->second.file); r += ",\"cls\":"; js(r, it->second.cls); }
    return r + ",\"pass\":[" + o + "]}";
}

std::string op_search(Source& s, const std::vector<std::string>& f) {
    if (s.bk()) return book_search(s, f);
    auto t0 = Clock::now();
    bool title = f[2] == "title";
    size_t k = size_t(std::min(2000, atoi(f[3].c_str())));
    double k1 = atof(f[4].c_str()), b = atof(f[5].c_str());
    bool all = f[6] == "AND";
    size_t max_terms = size_t(atoi(f[7].c_str()));
    Xapian::Database* db = handles().get(s, title);
    std::string o = "{\"hits\":[";
    if (db) {
        auto ts = query_terms(s, title, f[8], max_terms);
        if (!ts.empty()) {
            std::vector<Xapian::Query> q;
            for (auto& t : ts) q.emplace_back(t.t, t.wqf);
            Xapian::Enquire e(*db);
            e.set_weighting_scheme(Xapian::BM25Weight(k1, 0, 1, b, 0.5));
            e.set_query(Xapian::Query(all ? Xapian::Query::OP_AND : Xapian::Query::OP_OR, q.begin(), q.end()));
            e.set_time_limit(4.0);
            Xapian::MSet m = e.get_mset(0, Xapian::doccount(s.se() ? k * 3 / 2 + 20 : k + 20));
            std::set<std::string> seen;
            bool first = true;
            for (auto i = m.begin(); i != m.end() && seen.size() < k; ++i) {
                std::string p = i.get_document().get_data();
                if (p.size() > 2 && p[1] == '/') p = p.substr(2);
                uint32_t idx = UINT32_MAX;
                if (s.se()) { uint32_t q2 = se_qid(p); if (!q2) continue; p = "questions/" + std::to_string(q2); }
                else if (!wp_ok(p)) continue;
                std::string ttl = i.get_document().get_value(0);
                if (!s.se() || ttl.empty()) {
                    try {
                        auto en = s.zim->getEntryByPath(p);
                        auto it = en.getItem(true);
                        ttl = it.getTitle(); if (!s.se()) { p = it.getPath(); idx = uint32_t(s.zim->getEntryByPath(p).getIndex()); }
                    } catch (...) { continue; }
                }
                if (!seen.insert(p).second) continue;
                if (!first) o += ",";
                first = false;
                put_hit(o, s, p, ttl, i.get_weight(), idx);
            }
        }
    }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

std::string op_alias(Source& s, const std::vector<std::string>& f) {
    auto t0 = Clock::now();
    size_t per = size_t(atoi(f[2].c_str()));
    std::string o = "{\"hits\":[";
    if (s.alias.p) {
        auto rows = reinterpret_cast<const AliasRow*>(s.alias.p);
        size_t n = s.alias.n / sizeof(AliasRow);
        std::vector<std::string> w;
        { std::istringstream is(f[3]); std::string x; while (is >> x) w.push_back(x); }
        Handles& h = handles();
        std::set<std::pair<uint32_t, std::string>> seen;
        bool first = true;
        for (size_t len = std::min<size_t>(8, w.size()); len >= 1; len--)
            for (size_t i = 0; i + len <= w.size(); i++) {
                std::string g;
                bool content = false;
                for (size_t j = i; j < i + len; j++) { g += (j > i ? " " : "") + w[j]; std::string a = alias_norm(w[j]); content = content || (a.size() > 2 && !h.stop(a)); }
                std::string key = alias_norm(g);
                if (!content || key.size() < 2) continue;
                if (len == 1 && (key.size() < 3 || h.stop(key))) continue;
                uint64_t hv = hash64(key);
                auto it = std::lower_bound(rows, rows + n, hv, [](const AliasRow& r, uint64_t x) { return r.hash < x; });
                std::vector<AliasRow> c;
                for (; it != rows + n && it->hash == hv && c.size() < 400; ++it) c.push_back(*it);
                std::sort(c.begin(), c.end(), [](const AliasRow& a, const AliasRow& b) { return a.count > b.count; });
                uint64_t total = 0;
                for (auto& r : c) if (r.count < (1u << 30)) total += r.count;
                size_t used = 0;
                for (auto& r : c) {
                    if (used >= per) break;
                    if (r.count < (1u << 30) && uint64_t(r.count) * 20 < total) break;      // rare meanings of a common anchor
                    if (!seen.insert({r.target, key}).second) continue;
                    try {
                        auto e = s.zim->getEntryByPath(zim::entry_index_type(r.target));
                        if (!first) o += ",";
                        first = false; used++;
                        put_hit(o, s, e.getPath(), e.getTitle(), double(len), r.target);
                        o.pop_back();
                        o += ",\"a\":"; js(o, key);
                        o += r.count >= (1u << 30) ? (r.count & 1 ? ",\"k\":\"title\"}" : ",\"k\":\"redirect\"}") : ",\"k\":\"anchor\",\"c\":" + std::to_string(r.count) + ",\"of\":" + std::to_string(total) + "}";
                    } catch (...) {}
                }
            }
    }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

std::string op_dense(Source& s, const std::vector<std::string>& f) {
    auto t0 = Clock::now();
    size_t k = size_t(std::min(5000, atoi(f[2].c_str())));
    float lambda = float(atof(f[3].c_str()));
    std::string o = "{\"hits\":[";
    const std::string& hx = f[4];
    if (s.vec.p && hx.size() == DIM * 8) {
        for (char c : hx) if (!isxdigit(static_cast<unsigned char>(c))) return o + "],\"ms\":0}";
        float q[DIM];
        auto nib = [](char c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; };
        for (int i = 0; i < DIM; i++) { uint8_t by[4]; for (int j = 0; j < 4; j++) by[j] = uint8_t(nib(hx[size_t(i * 8 + j * 2)]) << 4 | nib(hx[size_t(i * 8 + j * 2 + 1)])); memcpy(&q[i], by, 4); }
        float nrm = 0;
        for (int i = 0; i < DIM; i++) nrm += q[i] * q[i];
        if (!std::isfinite(nrm)) return o + "],\"ms\":0}";
        nrm = std::sqrt(nrm) + 1e-9f;
        float n2 = 0;
        for (int i = 0; i < DIM; i++) { q[i] = q[i] / nrm - s.mean[size_t(i)]; n2 += q[i] * q[i]; }
        n2 = std::sqrt(n2) + 1e-9f;
        uint64_t qb[WORDS] = {};
        for (int i = 0; i < DIM; i++) { q[i] /= n2; if (q[i] > 0) qb[i / 64] |= 1ull << (i % 64); }
        std::vector<float> lut(size_t(BYTES) * 256);                  // asymmetric score per byte value
        for (int b = 0; b < BYTES; b++)
            for (int v = 0; v < 256; v++) { float x = 0; for (int j = 0; j < 8; j++) x += (v >> j & 1) ? q[b * 8 + j] : -q[b * 8 + j]; lut[size_t(b * 256 + v)] = x; }
        int add[256];
        bool boost = lambda > 0 && s.bonus.p && s.bonus.n == s.rows();
        for (int v = 0; v < 256; v++) add[v] = boost ? int(std::lround(lambda * 480.0f * float(v) / 20.0f)) : 0;
        const size_t N = s.rows(), T = std::min<size_t>(4, std::max<size_t>(1, N / 200000)), keep = 6000;
        struct C { int s; uint32_t r; };
        std::vector<std::vector<C>> cand(T);
        std::vector<std::thread> th;
        for (size_t t = 0; t < T; t++)
            th.emplace_back([&, t] {
                auto& c = cand[t];
                c.reserve(keep * 4 + 16);
                int thr = -100000;
                const uint8_t* bn = s.bonus.p;
                for (size_t r = N * t / T, e = N * (t + 1) / T; r < e; r++) {
                    uint64_t v[WORDS];
                    memcpy(v, s.vec.p + r * BYTES, BYTES);
                    int ham = 0;
                    for (int i = 0; i < WORDS; i++) ham += __builtin_popcountll(v[i] ^ qb[i]);
                    int sc = DIM - 2 * ham + (boost ? add[bn[r]] : 0);
                    if (sc > thr) {
                        c.push_back({sc, uint32_t(r)});
                        if (c.size() >= keep * 4) { std::nth_element(c.begin(), c.begin() + keep, c.end(), [](const C& a, const C& b) { return a.s > b.s; }); c.resize(keep); thr = c[keep - 1].s; for (auto& x : c) thr = std::min(thr, x.s); }
                    }
                }
            });
        for (auto& x : th) x.join();
        struct H { float s; uint32_t r; };
        std::vector<H> h;
        for (auto& c : cand)
            for (auto& x : c) {
                const uint8_t* v = s.vec.p + size_t(x.r) * BYTES;
                float a = 0;
                for (int b = 0; b < BYTES; b++) a += lut[size_t(b * 256 + v[b])];
                a /= std::sqrt(float(DIM));
                if (boost) a += lambda * float(s.bonus.p[x.r]) / 20.0f;
                h.push_back({a, x.r});
            }
        size_t m = std::min(k, h.size());
        std::partial_sort(h.begin(), h.begin() + long(m), h.end(), [](const H& a, const H& b) { return a.s > b.s; });
        for (size_t i = 0; i < m; i++) {
            uint32_t id;
            memcpy(&id, s.ids.p + size_t(h[i].r) * 4, 4);
            std::string p, t;
            uint32_t idx = UINT32_MAX;
            if (s.bk()) {
                try { Chunk c = chunk_of(handles().get(s, false)->get_document(id).get_data()); if (o.back() != '[') o += ","; put_book_hit(o, s, c, h[i].s); } catch (...) {}
                continue;
            }
            if (s.se()) p = "questions/" + std::to_string(id);
            try {
                if (s.se()) t = s.zim->getEntryByPath(p).getItem(true).getTitle();
                else { auto e = s.zim->getEntryByPath(zim::entry_index_type(id)); p = e.getPath(); t = e.getTitle(); idx = id; }
            } catch (...) { continue; }
            if (o.back() != '[') o += ",";
            put_hit(o, s, p, t, h[i].s, idx);
        }
    }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

template <class F> void parallel(size_t n, F f) {
    size_t T = std::min<size_t>(4, n);
    std::atomic<size_t> next{0};
    std::vector<std::thread> th;
    for (size_t t = 0; t < T; t++) th.emplace_back([&] { for (size_t i; (i = next++) < n;) f(i); });
    for (auto& x : th) x.join();
}

TermSet term_set(const Source& s, sv q) { TermSet t; for (auto& x : query_terms(s, false, q, 0)) t.idf[x.t] = x.idf; return t; }

double overlap(const TermSet& ts, sv text, Xapian::Stem& stem) {
    std::unordered_map<std::string, int> tf;
    size_t n = 0;
    for (auto& w : words(text)) { n++; std::string t = stem(w); auto it = ts.idf.find(t); if (it != ts.idf.end()) tf[t]++; }
    double x = 0;
    for (auto& k : tf) x += ts.idf.at(k.first) * (k.second * 2.0 / (k.second + 1.0));
    return x / (1 + 0.12 * std::log(1.0 + double(n) / 25));
}

// The HTML of a page, with its real path and title. A LibreTexts page (mindtouch2zim) index/page_N is an empty shell
// whose text is the htmlBody of content/page_content_N.json: that text is returned instead, as lkbuild reads it.
std::string page_html(Source& s, const std::string& path, std::string& real, std::string& title) {
    auto it = s.zim->getEntryByPath(path).getItem(true);
    real = it.getPath(); title = it.getTitle();
    if (real.compare(0, 11, "index/page_") == 0) {
        std::string json = "content/page_content_" + real.substr(11) + ".json";
        if (s.zim->hasEntryByPath(json)) return mindtouch_html(std::string(s.zim->getEntryByPath(json).getItem(true).getData()));
    }
    return std::string(it.getData());
}

// Is this Wikipedia page about a creative work (novel, film, game...)? Read from its category list.
bool creative_work(const std::string& html) {
    size_t a = html.find("\"wgCategories\":[");
    if (a == std::string::npos) return false;
    size_t e = html.find(']', a);
    std::string c = html.substr(a, e == std::string::npos ? 0 : e - a);
    for (auto& ch : c) ch = char(tolower(static_cast<unsigned char>(ch)));
    static const char* k[] = {"novels", "novel series", "fictional", " films\"", "film series", "films set", "television series", "television episodes",
                              "video games", "comics", "characters", "short stories", "book series", "science fiction works", "fantasy works",
                              "operas", "plays\"", "anime", "manga", "fiction set", "fictional universe"};
    for (auto x : k) if (c.find(x) != std::string::npos) return true;
    return false;
}

Loaded parse_loaded(Source& s, const std::string& /*path*/, const std::string& html, std::string real, std::string title) {
    Loaded l;
    l.path = real; l.title = title; l.html_size = html.size();
    if (s.se()) {
        l.se = se_parse(html, true);
        l.ps = se_passages(html, l.se, 12);               // superset: op_open needs 12; op_pass filters to 5
        l.path = "questions/" + std::to_string(l.se.qid);
        if (!l.se.title.empty()) l.title = l.se.title;
    } else {
        l.ps = wiki_passages(html);
        l.creative = creative_work(html);
    }
    return l;
}

std::shared_ptr<const Loaded> load_page(Source& s, const std::string& path) {
    std::string key = s.key;
    key += '\0';
    key += path;
    if (auto hit = page_cache.get(key)) return hit;
    std::string real, title, html = page_html(s, path, real, title);
    auto loaded = std::make_shared<Loaded>(parse_loaded(s, path, html, std::move(real), std::move(title)));
    page_cache.put(key, loaded, page_bytes(*loaded));
    // Also cache under the resolved path when it differs (same page, different alias/path form).
    if (loaded->path != path) {
        std::string rkey = s.key;
        rkey += '\0';
        rkey += loaded->path;
        page_cache.put(rkey, loaded, page_bytes(*loaded));
    }
    return loaded;
}

std::string op_snip(Source& s, const std::vector<std::string>& f) {
    if (s.bk()) return book_snip(s, f);
    auto t0 = Clock::now();
    std::vector<std::string> paths(f.begin() + 3, f.end());
    TermSet ts = term_set(s, f[2]);
    std::vector<std::string> out(paths.size());
    parallel(paths.size(), [&](size_t i) {
        Xapian::Stem stem("english");
        try {
            auto l = load_page(s, paths[i]);
            std::string x;
            if (s.se()) {
                for (auto& t : l->se.tags) x += (x.empty() ? "[" : ", ") + t;
                if (!x.empty()) x += "] ";
                std::string body;
                for (auto& q : l->ps) { if (q.group != 0) continue; body += q.text + " "; if (body.size() > 900) break; }
                x += trunc(body, 700);
            } else {
                std::string lead, best;
                double bs = -1;
                size_t seen = 0;
                for (auto& p : l->ps) {
                    if (++seen > 400) break;                 // preserve previous snip window
                    if (p.kind == "p" && lead.empty() && p.text.size() > 60) { lead = trunc(p.text, 450); continue; }
                    double v = overlap(ts, p.text, stem) + (p.kind == "row" ? 0.2 : 0);
                    if (v > bs) { bs = v; best = (p.head == "(lead)" || p.kind == "row" ? std::string() : p.head + ": ") + trunc(p.text, 520); }
                }
                x = lead + (best.empty() ? "" : " ... " + best);
            }
            std::string o = "{\"p\":"; js(o, paths[i]); o += ",\"t\":"; js(o, l->title); o += ",\"x\":"; js(o, x);
            o += ",\"z\":" + std::to_string(l->html_size) + "}";
            out[i] = o;
        } catch (...) {}
    });
    std::string o = "{\"pages\":[";
    for (auto& x : out) if (!x.empty()) { if (o.back() != '[') o += ","; o += x; }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

void put_passage(std::string& o, const Source& s, const Loaded& l, size_t i, double ov) {
    const Passage& p = l.ps[i];
    o += "{\"p\":"; js(o, l.path); o += ",\"t\":"; js(o, l.title); o += ",\"k\":"; js(o, p.kind); o += ",\"h\":"; js(o, p.head);
    o += ",\"x\":"; js(o, p.text); o += ",\"i\":" + std::to_string(i) + ",\"g\":" + std::to_string(p.group) + ",\"o\":"; put_num(o, ov);
    if (l.creative) o += ",\"cw\":1";
    if (s.se() && p.group > 0 && size_t(p.group) <= l.se.answers.size()) {
        auto& a = l.se.answers[size_t(p.group - 1)];
        o += ",\"as\":" + std::to_string(a.score) + ",\"aid\":" + std::to_string(a.id) + ",\"aa\":" + (a.accepted ? "1" : "0") + ",\"ad\":"; js(o, a.date);
    }
    o += "}";
}

std::string op_pass(Source& s, const std::vector<std::string>& f) {
    if (s.bk()) return book_pass(s, f);
    auto t0 = Clock::now();
    size_t limit = size_t(atoi(f[2].c_str())), per = size_t(atoi(f[3].c_str()));
    TermSet ts = term_set(s, f[4]);
    std::vector<std::string> paths(f.begin() + 5, f.end());
    struct PageScore { std::shared_ptr<const Loaded> page; std::vector<std::pair<double, size_t>> sc; }; // score, index in cached page
    std::vector<PageScore> pages(paths.size());
    parallel(paths.size(), [&](size_t i) {
        Xapian::Stem stem("english");
        try {
            pages[i].page = load_page(s, paths[i]);
            const auto& ps = pages[i].page->ps;
            for (size_t j = 0; j < ps.size(); j++) {
                if (s.se() && size_t(ps[j].group) > 5) continue;   // same as before: top 5 SE answers
                // the page title and heading give context that the passage itself often lacks
                double v = overlap(ts, ps[j].text, stem) + 0.35 * overlap(ts, ps[j].head, stem);
                if (ps[j].kind == "row" && ps[j].head.compare(0, 7, "infobox") == 0) v += v > 0 ? 4.0 : 0.6;
                if (!s.se() && j < 40 && ps[j].kind == "p" && ps[j].head == "(lead)") v += 1.5;
                if (s.se() && ps[j].group > 0) v += 0.5;
                pages[i].sc.push_back({v, j});
            }
            std::stable_sort(pages[i].sc.begin(), pages[i].sc.end(), [](auto& a, auto& b) { return a.first > b.first; });
            if (pages[i].sc.size() > per) pages[i].sc.resize(per);
        } catch (...) {}
    });
    struct E { double v; size_t page, idx; };
    std::vector<E> all;
    for (size_t i = 0; i < pages.size(); i++) for (auto& x : pages[i].sc) all.push_back({x.first, i, x.second});
    std::stable_sort(all.begin(), all.end(), [](const E& a, const E& b) { return a.v > b.v; });
    if (all.size() > limit) all.resize(limit);
    std::string o = "{\"pass\":[";
    for (auto& e : all) { if (o.back() != '[') o += ","; if (pages[e.page].page) put_passage(o, s, *pages[e.page].page, e.idx, e.v); }
    o += "],\"ms\":"; put_num(o, ms_since(t0), "%.0f"); o += "}";
    return o;
}

std::string op_open(Source& s, const std::vector<std::string>& f) {
    if (s.bk()) return book_open(s, f);
    auto l = load_page(s, f[2]);
    size_t from = size_t(std::max(0, atoi(f[3].c_str()))), n = size_t(std::max(1, atoi(f[4].c_str())));
    std::string o = "{\"total\":" + std::to_string(l->ps.size()) + ",\"title\":"; js(o, l->title); o += ",\"path\":"; js(o, l->path);
    if (s.se()) { o += ",\"score\":" + std::to_string(l->se.score) + ",\"asked\":"; js(o, l->se.asked); o += ",\"views\":" + std::to_string(l->se.views); }
    o += ",\"pass\":[";
    for (size_t i = from; i < l->ps.size() && i < from + n; i++) { if (o.back() != '[') o += ","; put_passage(o, s, *l, i, 0); }
    return o + "]}";
}

std::string op_status() {
    std::string o = "{\"sources\":[";
    for (auto& k : sources) {
        auto& s = *k.second;
        if (o.back() != '[') o += ",";
        o += "{\"key\":"; js(o, s.key); o += ",\"kind\":"; js(o, s.kind); o += ",\"lang\":"; js(o, s.lang);
        size_t sl = s.file.rfind('/');
        o += ",\"file\":"; js(o, s.file.substr(sl + 1)); o += ",\"uuid\":"; js(o, s.uuid);
        o += ",\"date\":"; js(o, s.date);
        if (s.bk()) o += ",\"docs\":" + std::to_string(s.docs.size());
        o += ",\"fulltext\":" + std::string(s.ft_off || s.bk() ? "true" : "false") + ",\"vectors\":" + std::to_string(s.rows());
        o += ",\"meta\":" + std::to_string(s.meta.n / sizeof(SeMeta)) + ",\"aliases\":" + std::to_string(s.alias.n / sizeof(AliasRow));
        o += ",\"note\":"; js(o, s.note); o += "}";
    }
    auto pc = page_cache.stats();
    auto bc = book_cache.stats();
    o += "],\"cache\":{\"page\":{\"hits\":" + std::to_string(pc.hits) + ",\"misses\":" + std::to_string(pc.misses) + ",\"entries\":" + std::to_string(pc.entries) + ",\"bytes\":" + std::to_string(pc.bytes) + "}";
    o += ",\"book\":{\"hits\":" + std::to_string(bc.hits) + ",\"misses\":" + std::to_string(bc.misses) + ",\"entries\":" + std::to_string(bc.entries) + ",\"bytes\":" + std::to_string(bc.bytes) + "}}}";
    return o;
}

std::string handle(const std::string& line) {
    auto f = split(line, '\t');
    auto need = [&](size_t n) { if (f.size() < n) throw std::runtime_error("too few fields for " + f[0]); };
    auto src = [&]() -> Source& {
        need(2);
        auto it = sources.find(f[1]);
        if (it == sources.end()) throw std::runtime_error("unknown source " + f[1]);
        return *it->second;
    };
    if (f[0] == "status") return op_status();
    if (f[0] == "search") { need(9); return op_search(src(), f); }
    if (f[0] == "alias") { need(4); return op_alias(src(), f); }
    if (f[0] == "dense") { need(5); return op_dense(src(), f); }
    if (f[0] == "snip") { need(4); return op_snip(src(), f); }
    if (f[0] == "pass") { need(6); return op_pass(src(), f); }
    if (f[0] == "open") { need(5); return op_open(src(), f); }
    throw std::runtime_error("unknown request " + f[0]);
}

void serve(int fd) {
    std::string in;
    char buf[65536];
    for (;;) {
        ssize_t n = read(fd, buf, sizeof buf);
        if (n <= 0) break;
        in.append(buf, size_t(n));
        if (in.size() > (32u << 20)) break;
        size_t e;
        while ((e = in.find('\n')) != std::string::npos) {
            std::string line = in.substr(0, e);
            in.erase(0, e + 1);
            active++;
            last_request = now_s();
            std::string out;
            try { out = handle(line); }
            catch (const Xapian::Error& x) { out = "{\"error\":"; js(out, x.get_description()); out += "}"; }
            catch (const std::exception& x) { out = "{\"error\":"; js(out, x.what()); out += "}"; }
            out += "\n";
            bool failed = false;
            for (size_t o = 0; o < out.size() && !failed;) {
                ssize_t w = write(fd, out.data() + o, out.size() - o);
                if (w > 0) o += size_t(w);
                else if (w < 0 && errno == EINTR) continue;
                else failed = true;
            }
            last_request = now_s();
            active--;
            if (failed) { close(fd); return; }
        }
    }
    close(fd);
}

}  // namespace

int main(int argc, char** argv) {
    std::string src, zim_dir, index_dir, sock;
    int idle = 60;
    for (int i = 1; i + 1 < argc; i += 2) {
        std::string a = argv[i];
        if (a == "--sources") src = argv[i + 1];
        else if (a == "--zim-dir") zim_dir = argv[i + 1];
        else if (a == "--index-dir") index_dir = argv[i + 1];
        else if (a == "--socket") sock = argv[i + 1];
        else if (a == "--idle") idle = atoi(argv[i + 1]);
    }
    if (src.empty() || zim_dir.empty() || index_dir.empty() || sock.empty()) {
        std::cerr << "usage: lookupd --sources F --zim-dir D --index-dir D --socket PATH [--idle MINUTES]\n";
        return 2;
    }
    signal(SIGPIPE, SIG_IGN);
    std::ifstream sf(src);
    for (std::string l; std::getline(sf, l);)
        if (!l.empty() && l[0] != '#') { try { load(l, zim_dir, index_dir); } catch (const std::exception& e) { std::cerr << "source skipped (" << l << "): " << e.what() << "\n"; } }
    if (sources.empty()) { std::cerr << "no sources loaded\n"; return 1; }
    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    sockaddr_un ad{};
    ad.sun_family = AF_UNIX;
    if (sock.size() >= sizeof ad.sun_path) { std::cerr << "socket path too long\n"; return 1; }
    strcpy(ad.sun_path, sock.c_str());
    {                                                                // another daemon already listening: leave its socket alone
        int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        bool live = probe >= 0 && connect(probe, reinterpret_cast<sockaddr*>(&ad), sizeof ad) == 0;
        if (probe >= 0) close(probe);
        if (live) { std::cerr << "lookupd already running on " << sock << "\n"; return 0; }
    }
    unlink(sock.c_str());
    umask(077);
    if (bind(ls, reinterpret_cast<sockaddr*>(&ad), sizeof ad) || listen(ls, 64)) { perror("bind"); return 1; }
    last_request = now_s();
    std::thread([&] {
        for (;;) { std::this_thread::sleep_for(std::chrono::seconds(20)); if (idle > 0 && active == 0 && now_s() - last_request > idle * 60) { unlink(sock.c_str()); _exit(0); } }
    }).detach();
    std::cerr << "lookupd ready: " << sources.size() << " sources\n";
    for (;;) {
        int c = accept(ls, nullptr, nullptr);
        if (c < 0) {
            if (errno == EMFILE || errno == ENFILE || errno == ENOBUFS || errno == ENOMEM) { std::this_thread::sleep_for(std::chrono::milliseconds(200)); continue; }
            if (errno == EINTR || errno == ECONNABORTED || errno == EPROTO) continue;
            break;
        }
        last_request = now_s();
        try { std::thread(serve, c).detach(); } catch (const std::exception&) { close(c); }
    }
    return 0;
}

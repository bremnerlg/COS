// text.h: HTML -> text, structure-aware passages, normalisation and hashing.
// Shared by lkbuild (index builder) and lookupd (daemon), so both see exactly the same text.
#pragma once
#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace lk {

using sv = std::string_view;

// ---------------------------------------------------------------- UTF-8 and entities

inline void put_utf8(std::string& o, uint32_t c) {
    if (c < 0x80) o += char(c);
    else if (c < 0x800) { o += char(0xC0 | c >> 6); o += char(0x80 | (c & 63)); }
    else if (c < 0x10000) { o += char(0xE0 | c >> 12); o += char(0x80 | ((c >> 6) & 63)); o += char(0x80 | (c & 63)); }
    else if (c < 0x110000) {
        o += char(0xF0 | c >> 18); o += char(0x80 | ((c >> 12) & 63));
        o += char(0x80 | ((c >> 6) & 63)); o += char(0x80 | (c & 63));
    }
}

// Length of the valid UTF-8 sequence starting at s[i], or 0 if it is invalid.
inline size_t utf8_len(sv s, size_t i) {
    unsigned char c = s[i];
    size_t n = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 0;
    if (!n || i + n > s.size()) return 0;
    for (size_t k = 1; k < n; k++) if ((static_cast<unsigned char>(s[i + k]) & 0xC0) != 0x80) return 0;
    return n;
}

// Cut to at most n bytes without splitting a character.
inline std::string trunc(sv s, size_t n) {
    if (s.size() <= n) return std::string(s);
    while (n > 0 && (static_cast<unsigned char>(s[n]) & 0xC0) == 0x80) n--;
    return std::string(s.substr(0, n));
}

inline const std::unordered_map<sv, sv>& entities() {
    static const std::unordered_map<sv, sv> m = {
        {"amp", "&"}, {"lt", "<"}, {"gt", ">"}, {"quot", "\""}, {"apos", "'"}, {"nbsp", " "}, {"ensp", " "},
        {"emsp", " "}, {"thinsp", " "}, {"ndash", "–"}, {"mdash", "—"}, {"minus", "−"},
        {"times", "×"}, {"divide", "÷"}, {"plusmn", "±"}, {"deg", "°"}, {"micro", "µ"},
        {"mu", "μ"}, {"Omega", "Ω"}, {"omega", "ω"}, {"pi", "π"}, {"alpha", "α"},
        {"beta", "β"}, {"gamma", "γ"}, {"delta", "δ"}, {"Delta", "Δ"}, {"theta", "θ"},
        {"lambda", "λ"}, {"sigma", "σ"}, {"phi", "φ"}, {"infin", "∞"}, {"le", "≤"},
        {"ge", "≥"}, {"ne", "≠"}, {"asymp", "≈"}, {"rarr", "→"}, {"larr", "←"},
        {"hellip", "…"}, {"lsquo", "‘"}, {"rsquo", "’"}, {"ldquo", "“"}, {"rdquo", "”"},
        {"bull", "•"}, {"middot", "·"}, {"copy", "©"}, {"reg", "®"}, {"trade", "™"},
        {"eacute", "é"}, {"egrave", "è"}, {"aacute", "á"}, {"iacute", "í"}, {"oacute", "ó"},
        {"uacute", "ú"}, {"ntilde", "ñ"}, {"ouml", "ö"}, {"uuml", "ü"}, {"auml", "ä"},
        {"szlig", "ß"}, {"sup2", "²"}, {"sup3", "³"}, {"frac12", "½"}, {"zwnj", ""}, {"zwj", ""}};
    return m;
}

// Decode the entity at h[i] (h[i] == '&'); appends to o and returns the number of bytes consumed.
inline size_t entity(sv h, size_t i, std::string& o) {
    size_t e = h.find(';', i);
    if (e == sv::npos || e - i > 12 || e == i + 1) { o += '&'; return 1; }
    sv n = h.substr(i + 1, e - i - 1);
    if (n[0] == '#') {
        std::string d(n.substr(1));
        uint32_t c = (!d.empty() && (d[0] == 'x' || d[0] == 'X')) ? strtoul(d.c_str() + 1, nullptr, 16) : strtoul(d.c_str(), nullptr, 10);
        if (c == 160 || c == 0x2009 || c == 0x202F || c == 0x2002 || c == 0x2003) o += ' ';
        else if (c >= 32 && c != 0x200B && c != 0xFEFF && c != 0xAD) put_utf8(o, c);
        return e - i + 1;
    }
    auto it = entities().find(n);
    if (it == entities().end()) { o += '&'; return 1; }
    o += it->second;
    return e - i + 1;
}

inline std::string unescape(sv s) {
    std::string o;
    for (size_t i = 0; i < s.size();) {
        if (s[i] == '&') i += entity(s, i, o);
        else o += s[i++];
    }
    return o;
}

// Append text, collapsing whitespace (also U+00A0, U+2009, U+202F) unless pre is set. Invalid bytes are dropped.
inline void add_text(std::string& o, sv s, bool pre) {
    std::string dec;
    if (s.find('&') != sv::npos) { dec = unescape(s); s = dec; }
    for (size_t i = 0; i < s.size();) {
        unsigned char c = s[i];
        if (c < 0x80) {
            if (c == '\r') { i++; continue; }
            if (!pre && isspace(c)) { if (!o.empty() && o.back() != ' ' && o.back() != '\n') o += ' '; }
            else if (c >= 32 || c == '\n' || c == '\t') o += char(c);
            i++; continue;
        }
        size_t n = utf8_len(s, i);
        if (!n) { i++; continue; }
        sv ch = s.substr(i, n);
        if (ch == " " || ch == " " || ch == " " || ch == " " || ch == " ") {
            if (!o.empty() && o.back() != ' ') o += ' ';
        } else if (ch != "​" && ch != "﻿" && ch != "­" && ch != "‎" && ch != "‏") o += ch;
        i += n;
    }
}

inline std::string trim(sv s) {
    size_t a = 0, b = s.size();
    while (a < b && isspace(static_cast<unsigned char>(s[a]))) a++;
    while (b > a && isspace(static_cast<unsigned char>(s[b - 1]))) b--;
    return std::string(s.substr(a, b - a));
}

// ---------------------------------------------------------------- tags

struct Tag {
    sv name;      // as written (Parsoid and sotoki emit lower case)
    sv attrs;
    bool close = false, self = false;
    size_t begin = 0, end = 0;  // [begin, end) in the document
};

// Finds the next tag at or after pos. Comments and declarations are skipped.
inline bool next_tag(sv h, size_t pos, Tag& t) {
    for (;;) {
        size_t a = h.find('<', pos);
        if (a == sv::npos || a + 1 >= h.size()) return false;
        if (h.compare(a, 4, "<!--") == 0) {
            size_t e = h.find("-->", a + 4);
            if (e == sv::npos) return false;
            pos = e + 3; continue;
        }
        char c = h[a + 1];
        if (!(isalpha(static_cast<unsigned char>(c)) || c == '/')) { pos = a + 1; continue; }
        size_t p = a + 1;
        t.close = c == '/';
        if (t.close) p++;
        size_t n = p;
        while (n < h.size() && (isalnum(static_cast<unsigned char>(h[n])) || h[n] == '-')) n++;
        t.name = h.substr(p, n - p);
        size_t q = n; char quote = 0;
        while (q < h.size()) {
            char x = h[q];
            if (quote) { if (x == quote) quote = 0; }
            else if (x == '"' || x == '\'') quote = x;
            else if (x == '>') break;
            q++;
        }
        if (q >= h.size()) return false;
        t.self = h[q - 1] == '/';
        t.attrs = h.substr(n, q - n);
        t.begin = a; t.end = q + 1;
        return true;
    }
}

inline sv attr(sv attrs, sv name) {
    size_t i = 0;
    while ((i = attrs.find(name, i)) != sv::npos) {
        size_t e = i + name.size();
        if ((i == 0 || isspace(static_cast<unsigned char>(attrs[i - 1]))) && e + 1 < attrs.size() && attrs[e] == '=') {
            char q = attrs[e + 1];
            if (q == '"' || q == '\'') {
                size_t z = attrs.find(q, e + 2);
                return z == sv::npos ? sv() : attrs.substr(e + 2, z - e - 2);
            }
        }
        i = e;
    }
    return {};
}

inline bool has(sv hay, sv needle) { return hay.find(needle) != sv::npos; }

inline bool is_void(sv n) {
    return n == "br" || n == "img" || n == "hr" || n == "input" || n == "link" || n == "meta" || n == "wbr" ||
           n == "col" || n == "source" || n == "area" || n == "base" || n == "embed" || n == "track";
}

// ---------------------------------------------------------------- passages

struct Passage {
    std::string kind;   // p, li, row, code, quote
    std::string head;   // section path, or the label context of a table row
    std::string text;
    int group = 0;      // Stack Exchange: 0 = question, n = n-th answer on the page
};

// Text of one element's inside, with superscripts kept ("10^6"), references and hidden parts removed.
struct Walker {
    sv h;
    size_t pos, end;
    bool wiki;
    std::vector<Passage> out;
    size_t max_passages = 600;

    std::string sec = "(lead)", sub;
    std::string buf;
    std::string kind = "p";
    bool in_block = false, pre = false;

    struct Cell { bool th; std::string text; int cs = 1, rs = 1; };
    struct Carry { int left = 0; std::string text; bool th = false; };   // a cell that spans into later rows
    struct Table {
        bool infobox = false, skip = false, body = false;
        std::vector<std::string> headers;                                // one name per grid column
        std::vector<Carry> carry;
        std::string caption, group;
    };
    std::vector<Table> tables;
    std::vector<std::vector<Cell>> rows;      // one open row per nested table
    std::vector<std::string> cellbuf;         // open cells
    std::vector<Cell> cellmeta;
    std::string heading; int heading_level = 0;

    struct Open { sv name; bool skip; };
    std::vector<Open> stack;
    int skip = 0;

    Walker(sv html, size_t a, size_t b, bool w) : h(html), pos(a), end(b), wiki(w) {}

    std::string& target() { return heading_level ? heading : !cellbuf.empty() ? cellbuf.back() : buf; }

    std::string head() const { return sub.empty() ? sec : sec + " > " + sub; }

    bool dropped_section() const {
        static const char* bad[] = {"References", "External links", "See also", "Further reading", "Notes", "Bibliography",
                                    "Citations", "Sources", "Footnotes", "Works cited"};
        for (auto b : bad) if (sec == b) return true;
        return false;
    }

    void flush() {
        std::string t = pre ? buf : trim(buf);
        buf.clear();
        if (out.size() >= max_passages || (wiki && dropped_section())) return;
        size_t min = kind == "p" ? 25 : kind == "code" ? 2 : 12;
        if (t.size() < min) return;
        out.push_back({kind, head(), trunc(t, kind == "code" ? 4000 : 2400), 0});
    }

    void end_row() {
        std::vector<Cell> row;
        if (!rows.empty()) { row = std::move(rows.back()); rows.back().clear(); }
        if (tables.empty() || tables.back().skip || row.empty() || out.size() >= max_passages) return;
        if (wiki && dropped_section()) return;
        Table& t = tables.back();
        std::string text;
        if (t.infobox) {
            if (row.size() == 1) { if (row[0].th) t.group = trunc(row[0].text, 80); return; }
            text = row[0].text + ": ";
            for (size_t i = 1; i < row.size(); i++) text += (i > 1 ? "; " : "") + row[i].text;
            if (row[0].text.empty() || row[1].text.empty()) return;
            std::string hd = "infobox" + (t.group.empty() ? "" : " > " + t.group);
            out.push_back({"row", hd, trunc(text, 700), 0});
            return;
        }
        // Lay the row out on the column grid, honouring rowspan and colspan.
        struct Slot { std::string text; bool th, carried; };
        std::vector<Slot> grid;
        size_t next = 0;
        bool all_th = true;
        while ((next < row.size() || (grid.size() < t.carry.size() && t.carry[grid.size()].left > 0)) && grid.size() < 24) {
            size_t col = grid.size();
            if (col < t.carry.size() && t.carry[col].left > 0) {
                t.carry[col].left--;
                grid.push_back({t.carry[col].text, t.carry[col].th, true});
                continue;
            }
            if (next >= row.size()) break;
            const Cell& c = row[next++];
            all_th = all_th && c.th;
            for (int k = 0; k < c.cs && grid.size() < 24; k++) {
                size_t at = grid.size();
                if (t.carry.size() <= at) t.carry.resize(at + 1);
                t.carry[at] = {c.rs - 1, c.text, c.th};
                grid.push_back({c.text, c.th, k > 0});
            }
        }
        if (all_th && !t.body && grid.size() > 1) {                      // header row: names stack up ("Depth (meters)")
            bool one = true;
            for (auto& g : grid) one = one && g.text == grid[0].text;
            if (one) { if (t.caption.empty()) t.caption = trunc(grid[0].text, 80); return; }
            if (t.headers.size() < grid.size()) t.headers.resize(grid.size());
            for (size_t i = 0; i < grid.size(); i++)
                if (!grid[i].text.empty() && t.headers[i].find(grid[i].text) == std::string::npos)
                    t.headers[i] += (t.headers[i].empty() ? "" : " ") + trunc(grid[i].text, 70);
            return;
        }
        t.body = true;
        std::string last;
        for (size_t i = 0; i < grid.size() && i < 16; i++) {
            if (grid[i].text.empty() || (grid[i].carried && grid[i].text == last)) continue;
            if (!text.empty()) text += "; ";
            if (i < t.headers.size() && !t.headers[i].empty()) text += t.headers[i] + ": ";
            text += trunc(grid[i].text, 260);
            last = grid[i].text;
        }
        if (text.size() < 8) return;
        out.push_back({"row", head() + (t.caption.empty() ? "" : " > table: " + trunc(t.caption, 80)), trunc(text, 1100), 0});
    }

    // Should this element and everything inside it be ignored?
    bool skipped(const Tag& t) {
        sv n = t.name;
        if (n == "script" || n == "style" || n == "svg" || n == "nav" || n == "noscript" || n == "template") return true;
        sv cls = attr(t.attrs, "class"), st = attr(t.attrs, "style");
        if (!st.empty() && (has(st, "display:none") || has(st, "display: none")) && n != "span") return true;
        if (!wiki) return has(cls, "js-post-menu") || has(cls, "post-signature") || has(cls, "comment-user");
        if (n == "sup" && (has(cls, "reference") || has(cls, "noprint") || has(cls, "Template-Fact"))) return true;
        if (n == "span" && !st.empty() && (has(st, "display:none") || has(st, "display: none")) && !has(cls, "mwe-math")) return true;
        static const char* bad[] = {"navbox", "reflist", "mw-references", "references", "mw-editsection", "noprint", "metadata",
                                    "ambox", "sistersitebox", "side-box", "hatnote", "shortdescription", "mw-empty-elt",
                                    "vertical-navbox", "sidebar", "catlinks", "printfooter", "portal-bar", "authority-control",
                                    "mw-cite-backlink", "geo-nondefault", "geo-multi-punct", "toc", "stub", "navigation-not-searchable"};
        if (!cls.empty()) for (auto b : bad) if (has(cls, b)) return true;
        return false;
    }

    void run() {
        Tag t;
        while (pos < end && out.size() < max_passages) {
            if (!next_tag(h, pos, t) || t.begin >= end) {
                if (!skip) add_text(target(), h.substr(pos, end - pos), pre);
                break;
            }
            if (!skip && t.begin > pos) add_text(target(), h.substr(pos, t.begin - pos), pre);
            pos = t.end;
            sv n = t.name;

            if (t.close) { close_tag(n); continue; }
            if (n == "script" || n == "style") {                     // raw text: jump to its end
                size_t e = h.find(n == "script" ? "</script" : "</style", pos);
                size_t g = e == sv::npos ? sv::npos : h.find('>', e);
                pos = g == sv::npos ? end : g + 1;
                continue;
            }
            if (n == "math") {                                       // keep the LaTeX source, drop the MathML
                if (!skip || has(attr(t.attrs, "class"), "mathjax")) {
                    sv alt = attr(t.attrs, "alttext");
                    if (!alt.empty()) {
                        std::string x = unescape(alt);
                        if (x.rfind("{\\displaystyle ", 0) == 0 && x.back() == '}') x = x.substr(15, x.size() - 16);
                        if (!skip) { target() += " $"; add_text(target(), x, false); target() += "$ "; }
                    }
                }
                size_t e = h.find("</math>", pos);
                pos = e == sv::npos ? end : e + 7;
                continue;
            }
            if (n == "br") { if (!skip) { if (pre) target() += '\n'; else if (!target().empty() && target().back() != ' ') target() += ' '; } continue; }
            if (is_void(n) || t.self) continue;
            bool sk = skip > 0 || skipped(t);
            stack.push_back({n, sk});
            if (sk) { skip++; continue; }
            open_tag(t);
        }
        flush();
    }

    void open_tag(const Tag& t) {
        sv n = t.name;
        if (n == "h2" || n == "h3" || n == "h4") { flush(); heading.clear(); heading_level = n[1] - '0'; }
        else if (n == "table") {
            flush();
            Table tb; sv cls = attr(t.attrs, "class");
            tb.infobox = has(cls, "infobox");
            tb.skip = wiki && !tb.infobox && !has(cls, "wikitable") && !has(cls, "sortable");
            tables.push_back(tb); rows.emplace_back();
        }
        else if (n == "tr") { if (!rows.empty()) rows.back().clear(); }
        else if ((n == "td" || n == "th") && !tables.empty()) {
            Cell c{n == "th", {}};
            sv cs = attr(t.attrs, "colspan"), rs = attr(t.attrs, "rowspan");
            if (!cs.empty()) c.cs = std::clamp(atoi(std::string(cs).c_str()), 1, 24);
            if (!rs.empty()) c.rs = std::clamp(atoi(std::string(rs).c_str()), 1, 400);
            cellbuf.emplace_back(); cellmeta.push_back(c);
        }
        else if (n == "caption" && !tables.empty()) { cellbuf.emplace_back(); cellmeta.push_back({false, {}}); }
        else if (!cellbuf.empty()) {
            if (n == "li" || n == "p" || n == "div") { if (!cellbuf.back().empty() && cellbuf.back().back() != ' ') cellbuf.back() += "; "; }
            else if (n == "sup") cellbuf.back() += '^';
        }
        else if (n == "p" || n == "dd" || n == "dt") { flush(); kind = "p"; }
        else if (n == "li") { flush(); kind = "li"; }
        else if (n == "blockquote") { flush(); kind = "quote"; }
        else if (n == "pre") { flush(); kind = "code"; pre = true; }
        else if (n == "div" && !pre) { if (!buf.empty() && buf.back() != ' ') buf += ' '; }
        else if (n == "sup") target() += '^';
        else if (n == "code" && !pre) target() += '`';
    }

    void close_tag(sv n) {
        // pop to the matching open element; ignore stray end tags
        size_t i = stack.size();
        while (i > 0 && stack[i - 1].name != n) { i--; if (stack.size() - i > 40) return; }
        if (i == 0) return;
        bool was_skip = stack[i - 1].skip;
        while (stack.size() >= i) { if (stack.back().skip) skip--; stack.pop_back(); }
        if (was_skip) return;
        if (n == "h2" || n == "h3" || n == "h4") {
            std::string t = trim(heading);
            if (heading_level == 2) { sec = trunc(t, 90); sub.clear(); }
            else if (heading_level == 3) sub = trunc(t, 90);
            heading_level = 0; heading.clear(); buf.clear(); kind = "p";
        }
        else if (n == "td" || n == "th") {
            if (!cellbuf.empty()) {
                Cell c = cellmeta.back();
                c.text = trim(cellbuf.back());
                cellbuf.pop_back(); cellmeta.pop_back();
                if (!rows.empty()) rows.back().push_back(c);
            }
        }
        else if (n == "caption") {
            if (!cellbuf.empty()) { if (!tables.empty()) tables.back().caption = trim(cellbuf.back()); cellbuf.pop_back(); cellmeta.pop_back(); }
        }
        else if (n == "tr") end_row();
        else if (n == "table") { if (!tables.empty()) { tables.pop_back(); rows.pop_back(); } buf.clear(); kind = "p"; }
        else if (n == "pre") { flush(); pre = false; kind = "p"; }
        else if (cellbuf.empty() && (n == "p" || n == "dd" || n == "dt" || n == "li" || n == "blockquote")) { flush(); kind = "p"; }
        else if (n == "code" && !pre) target() += '`';
    }
};

inline std::vector<Passage> wiki_passages(sv html, size_t max = 600) {
    size_t a = html.find("id=\"mw-content-text\"");
    if (a == sv::npos) a = html.find("<body");
    if (a == sv::npos) a = 0;
    a = html.find('>', a);
    a = a == sv::npos ? 0 : a + 1;
    Walker w(html, a, html.size(), true);
    w.max_passages = max;
    w.run();
    return std::move(w.out);
}

// ---------------------------------------------------------------- Stack Exchange pages

struct SeAnswer { uint32_t id = 0; int score = 0; bool accepted = false; std::string date, edited; size_t body_a = 0, body_b = 0; };
struct SePage {
    uint32_t qid = 0; int score = 0; uint32_t views = 0; std::string title, asked, active; std::vector<std::string> tags;
    size_t body_a = 0, body_b = 0;
    std::vector<SeAnswer> answers;
};

inline long num_after(sv h, size_t pos, sv key, size_t limit = 2000) {
    size_t a = h.find(key, pos);
    if (a == sv::npos || a - pos > limit) return 0;
    return strtol(std::string(h.substr(a + key.size(), 14)).c_str(), nullptr, 10);
}

// "answered Mar 03 '09 at 10:17" -> "2009-03-03" (empty if not found between from and to)
inline std::string card_date(sv h, size_t from, size_t to, sv key) {
    size_t d = h.find(key, from);
    if (d == sv::npos || d >= to) return {};
    sv v = h.substr(d + key.size(), 14);
    static const char* mon = "JanFebMarAprMayJunJulAugSepOctNovDec";
    const char* m = v.size() >= 10 ? strstr(mon, std::string(v.substr(0, 3)).c_str()) : nullptr;
    size_t q = v.find('\'');
    if (!m || (m - mon) % 3 || q == sv::npos || q + 2 >= v.size()) {
        size_t e = v.find("&#");                                       // the apostrophe may be escaped
        if (!m || (m - mon) % 3 || e == sv::npos) return {};
        size_t semi = h.find(';', d);
        if (semi == sv::npos || semi > d + 60) return {};
        v = h.substr(d + key.size(), semi + 3 - d - key.size()); q = v.size() - 3;
    }
    int month = int(m - mon) / 3 + 1, day = atoi(std::string(v.substr(4, 2)).c_str()), yy = atoi(std::string(v.substr(q + 1, 2)).c_str());
    if (day < 1 || day > 31) return {};
    char b[24];
    snprintf(b, sizeof b, "20%02d-%02d-%02d", yy, month, day);
    return b;
}

// End of the <div> whose start tag begins at a.
inline size_t div_end(sv h, size_t a) {
    int depth = 0; Tag t; size_t p = a;
    while (next_tag(h, p, t)) {
        p = t.end;
        if (t.name == "script" || t.name == "style") { if (!t.close) { size_t e = h.find(t.name == "script" ? "</script" : "</style", p); if (e == sv::npos) return h.size(); p = e; } continue; }
        if (t.name != "div" || t.self) continue;
        depth += t.close ? -1 : 1;
        if (depth == 0) return t.begin;
    }
    return h.size();
}

inline bool se_body(sv h, size_t from, size_t to, size_t& a, size_t& b) {
    size_t x = h.find("js-post-body\"", from);
    if (x == sv::npos || x >= to) return false;
    size_t d = h.rfind("<div", x);
    if (d == sv::npos) return false;
    a = h.find('>', x) + 1;
    b = std::min(to, div_end(h, d));
    return b > a;
}

inline SePage se_parse(sv h, bool bodies) {
    SePage p;
    size_t q = h.find("data-questionid=\"");
    if (q == sv::npos) return p;
    p.qid = strtoul(std::string(h.substr(q + 17, 12)).c_str(), nullptr, 10);
    p.score = int(num_after(h, q, "data-score=\"", 200));
    size_t hd = h.find("id=\"question-header\"");
    if (hd != sv::npos && hd < q) {
        sv head = h.substr(hd, q - hd);
        size_t a = head.find("class=\"question-hyperlink\"");
        if (a != sv::npos) { a = head.find('>', a) + 1; size_t e = head.find("</a>", a); if (e != sv::npos) add_text(p.title, head.substr(a, e - a), false); }
        size_t d = head.find("itemprop=\"dateCreated\" datetime=\"");
        if (d != sv::npos) p.asked = std::string(head.substr(d + 33, 10));
        d = head.find("Active</span>");
        if (d != sv::npos) { d = head.find("datetime=\"", d); if (d != sv::npos) p.active = std::string(head.substr(d + 10, 10)); }
        d = head.find("title=\"Viewed ");
        if (d != sv::npos) { std::string n; for (size_t i = d + 14; i < head.size() && (isdigit(static_cast<unsigned char>(head[i])) || head[i] == ','); i++) if (head[i] != ',') n += head[i]; p.views = strtoul(n.c_str(), nullptr, 10); }
    }
    size_t ans = h.find("id=\"answers\"", q);
    size_t qend = ans == sv::npos ? h.size() : ans;
    size_t tl = h.find("post-taglist", q);
    if (tl != sv::npos && tl < qend) {
        size_t lim = std::min(qend, tl + 6000);
        for (size_t i = tl; p.tags.size() < 5;) {
            i = h.find("rel=\"tag\">", i);
            if (i == sv::npos || i >= lim) break;
            i += 10; size_t e = h.find('<', i);
            if (e == sv::npos) break;
            p.tags.push_back(unescape(h.substr(i, e - i)));
        }
    }
    if (bodies) se_body(h, q, qend, p.body_a, p.body_b);
    for (size_t i = qend; i < h.size();) {
        size_t a = h.find("<div id=\"answer-", i);
        if (a == sv::npos) break;
        size_t g = h.find('>', a);
        if (g == sv::npos) break;
        sv tag = h.substr(a, g - a);
        SeAnswer x;
        x.id = strtoul(std::string(tag.substr(16, 12)).c_str(), nullptr, 10);
        x.accepted = has(tag, "accepted-answer");
        x.score = int(num_after(tag, 0, "data-score=\"", tag.size()));
        size_t nx = h.find("<div id=\"answer-", g);
        size_t stop = nx == sv::npos ? h.size() : nx;
        if (bodies) {
            se_body(h, g, stop, x.body_a, x.body_b);
            if (x.body_b) {
                x.date = card_date(h, x.body_b, stop, "datetime=\"answered ");
                x.edited = card_date(h, x.body_b, stop, "datetime=\"edited ");
            }
        }
        p.answers.push_back(x);
        i = stop;
        if (nx == sv::npos) break;
    }
    return p;
}

inline std::vector<Passage> se_passages(sv h, const SePage& p, size_t max_answers) {
    std::vector<Passage> out;
    auto body = [&](size_t a, size_t b, int group) {
        if (b <= a) return;
        Walker w(h, a, b, false);
        w.sec = group ? "answer" : "question"; w.max_passages = 60;
        w.run();
        for (auto& x : w.out) { x.group = group; x.head = group ? "answer" : "question"; out.push_back(std::move(x)); }
    };
    body(p.body_a, p.body_b, 0);
    std::vector<size_t> order(p.answers.size());
    for (size_t i = 0; i < order.size(); i++) order[i] = i;
    std::stable_sort(order.begin(), order.end(), [&](size_t x, size_t y) {
        const auto &A = p.answers[x], &B = p.answers[y];
        double a = A.score + (A.accepted ? 3 + 0.5 * std::abs(A.score) : 0), b = B.score + (B.accepted ? 3 + 0.5 * std::abs(B.score) : 0);
        return a > b;
    });
    for (size_t k = 0; k < order.size() && k < max_answers; k++) body(p.answers[order[k]].body_a, p.answers[order[k]].body_b, int(order[k]) + 1);
    return out;
}

// ---------------------------------------------------------------- alias keys

// Key used for titles, redirects, link anchors and question n-grams: lower case (ASCII and Latin-1/Greek/Cyrillic
// basics are left as written), single spaces, outer punctuation removed.
inline std::string alias_norm(sv s) {
    std::string o;
    for (size_t i = 0; i < s.size(); i++) {
        unsigned char c = s[i];
        if (c == '_' || isspace(c)) { if (!o.empty() && o.back() != ' ') o += ' '; }
        else if (c < 0x80) o += char(tolower(c));
        else if (c == 0xE2 && i + 2 < s.size() && static_cast<unsigned char>(s[i + 1]) == 0x80) {
            unsigned char d = s[i + 2];
            if (d == 0x98 || d == 0x99) o += '\'';                       // curly quotes
            else if (d == 0x90 || d == 0x91 || d == 0x92 || d == 0x93 || d == 0x94) o += '-';   // dashes
            else if (d == 0x9C || d == 0x9D) o += '"';
            else { o += s[i]; o += s[i + 1]; o += s[i + 2]; }
            i += 2;
        }
        else o += s[i];
    }
    auto outer = [](char c) { return c == ' ' || c == '.' || c == ',' || c == ';' || c == ':' || c == '?' || c == '!' || c == '"' || c == '\'' || c == '(' || c == '['; };
    size_t a = 0, b = o.size();
    while (a < b && outer(o[a])) a++;
    while (b > a && (outer(o[b - 1]) || o[b - 1] == ']')) b--;
    return o.substr(a, b - a);
}

inline uint64_t hash64(sv s) {
    uint64_t h = 1469598103934665603ull;
    for (unsigned char c : s) { h ^= c; h *= 1099511628211ull; }
    h ^= h >> 32; h *= 0xd6e8feb86659fd93ull; h ^= h >> 32; h *= 0xd6e8feb86659fd93ull; h ^= h >> 32;
    return h;
}

// ---------------------------------------------------------------- JSON input

// The string value of the first "key" in a JSON text, unescaped ("" when there is none). Enough for the one value read
// this way: the htmlBody of a LibreTexts page (mindtouch2zim stores each page's text as {"htmlBody": "...", ...}).
inline std::string json_string(sv j, sv key) {
    auto space = [&](size_t& p) { while (p < j.size() && (j[p] == ' ' || j[p] == '\t' || j[p] == '\n' || j[p] == '\r')) p++; };
    auto hex4 = [&](size_t at, uint32_t& v) {
        if (at + 4 > j.size()) return false;
        v = 0;
        for (size_t k = at; k < at + 4; k++) {
            char c = j[k];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= uint32_t(c - '0');
            else if (c >= 'a' && c <= 'f') v |= uint32_t(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= uint32_t(c - 'A' + 10);
            else return false;
        }
        return true;
    };
    std::string q = "\"";
    q += key; q += '"';
    size_t p = j.find(q);
    if (p == sv::npos) return {};
    p += q.size(); space(p);
    if (p >= j.size() || j[p] != ':') return {};
    p++; space(p);
    if (p >= j.size() || j[p] != '"') return {};
    std::string o;
    for (size_t i = p + 1; i < j.size(); i++) {
        char c = j[i];
        if (c == '"') return o;
        if (c != '\\') { o += c; continue; }
        if (++i >= j.size()) break;
        switch (j[i]) {
            case 'n': o += '\n'; break;
            case 't': o += '\t'; break;
            case 'r': o += '\r'; break;
            case 'b': o += '\b'; break;
            case 'f': o += '\f'; break;
            case 'u': {                                  // \uXXXX, a surrogate pair read as one character
                uint32_t u, lo;
                if (!hex4(i + 1, u)) return o;
                i += 4;
                if (u >= 0xD800 && u < 0xDC00 && i + 6 < j.size() && j[i + 1] == '\\' && j[i + 2] == 'u' && hex4(i + 3, lo) &&
                    lo >= 0xDC00 && lo < 0xE000) {
                    u = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00);
                    i += 6;
                }
                put_utf8(o, u);
                break;
            }
            default: o += j[i];                          // \" \\ \/
        }
    }
    return o;                                            // not terminated: what was read
}

// The text of a LibreTexts page (mindtouch2zim's content/page_content_N.json) as a body: its htmlBody, without the
// MathJax macro definitions LibreTexts hides before the text (<div class="hiddentext">...</div>).
inline std::string mindtouch_html(sv json) {
    std::string h = json_string(json, "htmlBody");
    for (size_t a; (a = h.find("<div class=\"hiddentext\">")) != std::string::npos;) {
        size_t b = h.find("</div>", a);
        h.erase(a, b == std::string::npos ? std::string::npos : b + 6 - a);
    }
    return "<body>" + h + "</body>";
}

// ---------------------------------------------------------------- JSON output

inline void js(std::string& o, sv s) {
    o += '"';
    for (size_t i = 0; i < s.size();) {
        unsigned char c = s[i];
        if (c < 0x80) {
            switch (c) {
                case '"': o += "\\\""; break;
                case '\\': o += "\\\\"; break;
                case '\n': o += "\\n"; break;
                case '\t': o += "\\t"; break;
                case '\r': break;
                default: if (c >= 32) o += char(c); else o += ' ';
            }
            i++;
        } else {
            size_t n = utf8_len(s, i);
            if (n) { o += s.substr(i, n); i += n; } else i++;
        }
    }
    o += '"';
}

}  // namespace lk

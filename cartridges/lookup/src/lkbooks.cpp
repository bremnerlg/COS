// lkbooks: chunks.tsv + docs.tsv (from lkbooks.py) -> one compact, immutable search database plus text.tsv for embedding.
//   lkbooks BUILD_DIR
// Every chunk is a document. Terms: stems with a per-language prefix (English has none), raw identifiers with prefix R,
// boolean terms Q<doc>/<page> (page) and L<lang>. Positions are kept, so exact phrases can be searched.
#include <xapian.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <sstream>
#include "books.h"
#include "platform.h"

using namespace lk;

int main(int c, char** v) {
    platform_init();
    if (c != 2) { std::cerr << "usage: lkbooks BUILD_DIR\n"; return 2; }
    std::string d = v[1];
    struct Doc { std::string title, lang, cls; int dup; };
    std::map<int, Doc> docs;
    std::ifstream df(d + "/docs.tsv");
    for (std::string l; std::getline(df, l);) { auto f = fields(l); if (f.size() >= 8) docs[atoi(f[0].c_str())] = {f[1], f[4], f[5], atoi(f[7].c_str())}; }
    try {
        std::string tmp = d + "/books.tmp";
        std::filesystem::remove_all(tmp);
        Xapian::WritableDatabase db(tmp, Xapian::DB_CREATE_OR_OVERWRITE | Xapian::DB_NO_TERMLIST);
        std::ofstream tx(d + "/text.tsv");
        std::ifstream cf(d + "/chunks.tsv");
        std::map<std::string, Xapian::Stem> stems;
        size_t n = 0;
        for (std::string l; std::getline(cf, l);) {
            auto f = fields(l);
            if (f.size() < 6) continue;
            auto it = docs.find(atoi(f[0].c_str()));
            if (it == docs.end()) continue;
            const Doc& doc = it->second;
            std::string text = unescape_nl(f[5]);
            auto si = stems.find(doc.lang);
            if (si == stems.end()) si = stems.emplace(doc.lang, Xapian::Stem(stem_name(doc.lang))).first;
            Xapian::Stem& stem = si->second;
            std::string pre = lang_prefix(doc.lang);
            Xapian::Document x;
            x.set_data(f[0] + "\t" + f[1] + "\t" + f[2] + "\t" + f[3] + "\t" + f[4] + "\t" + f[5]);
            Xapian::termpos pos = 0;
            for (auto& w : book_words(text)) {
                pos++;
                x.add_posting(pre + stem(w), pos);
                if (is_identifier(w)) { x.add_term("R" + w); for (auto& s : parts_of(w)) x.add_term(pre + stem(s)); }
            }
            for (auto& w : book_words(doc.title + " " + f[4])) x.add_term(pre + stem(w));       // context: book and section
            x.add_boolean_term("Q" + f[0] + "/" + f[1]);
            x.add_boolean_term("L" + doc.lang);
            x.add_boolean_term("K" + doc.cls);
            Xapian::docid id = db.add_document(x);
            std::string one = text;
            for (auto& ch : one) if (ch == '\n' || ch == '\t') ch = ' ';
            if (!doc.dup) tx << id << "\tA\t" << doc.title.substr(0, 60) << (f[4].empty() ? "" : ", " + f[4].substr(0, 60)) << "\t" << one << "\n";
            if (++n % 100000 == 0) std::cerr << "  " << n << " chunks\n";
        }
        db.commit();
        std::string single = d + "/books.xapian";
        std::filesystem::remove(single);
        db.compact(single, Xapian::DBCOMPACT_SINGLE_FILE);
        db.close();
        std::filesystem::remove_all(tmp);
        std::cerr << "books: " << n << " chunks indexed\n";
    } catch (const Xapian::Error& e) { std::cerr << e.get_description() << "\n"; return 1; }
    return 0;
}

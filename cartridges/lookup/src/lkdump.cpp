// lkdump: print what the extractor sees on a page, to check it by eye.
//   lkdump wp|se FILE.zim PATH [MAX]
#include <zim/archive.h>
#include <zim/item.h>
#include <iostream>
#include "platform.h"
#include "text.h"

int main(int c, char** v) {
    lk::platform_init();
    if (c < 4) { std::cerr << "usage: lkdump wp|se FILE.zim PATH [MAX]\n"; return 2; }
    size_t max = c > 4 ? size_t(atoi(v[4])) : 30;
    try {
        zim::Archive a(v[2]);
        auto it = a.getEntryByPath(std::string(v[3])).getItem(true);
        std::string h(it.getData());
        std::cout << "# " << it.getPath() << " | " << it.getTitle() << " | " << h.size() << " bytes\n";
        std::vector<lk::Passage> ps;
        if (std::string(v[1]) == "se") {
            auto p = lk::se_parse(h, true);
            std::cout << "qid " << p.qid << " score " << p.score << " views " << p.views << " asked " << p.asked << " active " << p.active << " tags";
            for (auto& t : p.tags) std::cout << " [" << t << "]";
            std::cout << " title: " << p.title << "\n";
            for (size_t i = 0; i < p.answers.size() && i < 6; i++)
                std::cout << "  answer " << p.answers[i].id << " score " << p.answers[i].score << (p.answers[i].accepted ? " ACCEPTED" : "") << " date " << p.answers[i].date << " body " << p.answers[i].body_b - p.answers[i].body_a << "\n";
            ps = lk::se_passages(h, p, 3);
        } else ps = lk::wiki_passages(h);
        std::cout << ps.size() << " passages\n";
        for (size_t i = 0; i < ps.size() && i < max; i++)
            std::cout << "[" << ps[i].kind << " g" << ps[i].group << " | " << ps[i].head << "] " << lk::trunc(ps[i].text, 300) << "\n";
    } catch (const std::exception& e) { std::cerr << "ERR " << e.what() << "\n"; return 1; }
}

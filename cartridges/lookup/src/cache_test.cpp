#include "pagecache.h"

#include <cassert>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

using lk::LruCache;

struct V { std::string s; };

static std::shared_ptr<const V> val(std::string s) { return std::make_shared<V>(V{std::move(s)}); }

int main() {
    {
        LruCache<V> c(2, 1024);
        auto a = val("a");
        c.put("k1", a, 10);
        auto g = c.get("k1");
        assert(g && g->s == "a");
        assert(!c.get("missing"));
        auto st = c.stats();
        assert(st.hits == 1);
        assert(st.misses == 1);
        assert(st.entries == 1);
    }
    {
        // LRU eviction by entry count
        LruCache<V> c(2, 1024);
        c.put("a", val("a"), 1);
        c.put("b", val("b"), 1);
        (void)c.get("a"); // make b LRU
        c.put("c", val("c"), 1);
        assert(c.get("a"));
        assert(!c.get("b"));
        assert(c.get("c"));
    }
    {
        // byte cap eviction
        LruCache<V> c(10, 5);
        c.put("a", val("a"), 3);
        c.put("b", val("b"), 3);
        assert(!c.get("a"));
        assert(c.get("b"));
    }
    {
        // key distinguishes source/path by caller convention (NUL-separated)
        LruCache<V> c(10, 100);
        std::string k1 = std::string("wp") + '\0' + "A";
        std::string k2 = std::string("se") + '\0' + "A";
        c.put(k1, val("wa"), 1);
        c.put(k2, val("sa"), 1);
        auto g1 = c.get(k1); auto g2 = c.get(k2);
        assert(g1 && g1->s == "wa");
        assert(g2 && g2->s == "sa");
        // same path different source must not collide
        assert(c.stats().entries == 2);
    }
    {
        // concurrent get/put smoke
        LruCache<V> c(64, 4096);
        std::vector<std::thread> th;
        for (int t = 0; t < 4; t++) {
            th.emplace_back([&, t] {
                for (int i = 0; i < 500; i++) {
                    std::string k = "k" + std::to_string((i + t) % 32);
                    c.put(k, val(k), k.size());
                    auto g = c.get(k);
                    assert(!g || g->s.size() > 0);
                }
            });
        }
        for (auto& x : th) x.join();
        auto st = c.stats();
        assert(st.entries > 0);
        assert(st.entries <= 64);
    }
    std::cout << "ok\n";
    return 0;
}

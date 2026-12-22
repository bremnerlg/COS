// zimraw.h: minimal read-only ZIM access for full passes (header, directory entries, clusters), by a file mapping.
// libzim is used for interactive reads; this exists because a full pass needs (cluster, blob) -> entry without
// libzim's per-entry overhead.
#pragma once
#include <zstd.h>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>
#include "platform.h"

namespace lk {

struct Dirent {
    bool redirect = false;
    char ns = 0;
    uint16_t mime = 0;
    uint32_t cluster = 0, blob = 0, target = 0;
    std::string_view path, title;
};

class ZimRaw {
public:
    explicit ZimRaw(const std::string& file) {
        if (!map_.open(file)) throw std::runtime_error("cannot open " + file);
        p_ = map_.p; size_ = map_.n;
        if (size_ < 80) throw std::runtime_error("not a ZIM file: " + file);
        if (rd<uint32_t>(0) != 0x44D495A) throw std::runtime_error("not a ZIM file: " + file);
        entries_ = rd<uint32_t>(24); clusters_ = rd<uint32_t>(28);
        path_ptr_ = rd<uint64_t>(32); cluster_ptr_ = rd<uint64_t>(48); mime_ptr_ = rd<uint64_t>(56);
        char u[33];
        for (int i = 0; i < 16; i++) snprintf(u + 2 * i, 3, "%02x", p_[8 + i]);
        uuid_ = u;
        for (size_t o = mime_ptr_; p_[o];) { std::string m(reinterpret_cast<const char*>(p_ + o)); mimes_.push_back(m); o += m.size() + 1; }
    }

    uint32_t entries() const { return entries_; }
    const std::string& uuid() const { return uuid_; }

    bool is_html(uint16_t m) const { return m < mimes_.size() && mimes_[m].compare(0, 9, "text/html") == 0; }

    Dirent dirent(uint32_t i) const {
        const uint8_t* d = p_ + rd<uint64_t>(path_ptr_ + 8ull * i);
        Dirent e;
        memcpy(&e.mime, d, 2);
        e.ns = char(d[3]);
        const char* s;
        if (e.mime == 0xffff) { e.redirect = true; memcpy(&e.target, d + 8, 4); s = reinterpret_cast<const char*>(d + 12); }
        else { memcpy(&e.cluster, d + 8, 4); memcpy(&e.blob, d + 12, 4); s = reinterpret_cast<const char*>(d + 16); }
        e.path = s;
        const char* t = s + e.path.size() + 1;
        e.title = *t ? std::string_view(t) : e.path;
        return e;
    }

    // Decompresses a cluster into buf and returns the blob boundaries (offsets into buf).
    bool cluster(uint32_t c, std::vector<char>& buf, std::vector<uint64_t>& off) const {
        uint64_t o = rd<uint64_t>(cluster_ptr_ + 8ull * c);
        uint8_t info = p_[o];
        int type = info & 15, w = (info & 16) ? 8 : 4;
        const char* base;
        size_t have;
        if (type == 5) {
            static thread_local ZSTD_DStream* ds = ZSTD_createDStream();
            ZSTD_initDStream(ds);
            ZSTD_inBuffer in{p_ + o + 1, size_ - o - 1, 0};
            if (buf.size() < (4u << 20)) buf.resize(4u << 20);
            ZSTD_outBuffer out{buf.data(), buf.size(), 0};
            for (;;) {
                size_t r = ZSTD_decompressStream(ds, &out, &in);
                if (ZSTD_isError(r)) return false;
                if (r == 0) break;
                if (out.pos == out.size) { buf.resize(buf.size() * 2); out.dst = buf.data(); out.size = buf.size(); }
                else if (in.pos == in.size) return false;
            }
            base = buf.data(); have = out.pos;
        } else if (type == 1 || type == 0) {
            base = reinterpret_cast<const char*>(p_ + o + 1); have = size_ - o - 1;
        } else return false;
        if (have < size_t(w)) return false;
        uint64_t first = 0;
        memcpy(&first, base, size_t(w));
        size_t n = first / size_t(w);
        if (n < 2 || first > have) return false;
        off.resize(n);
        for (size_t i = 0; i < n; i++) { uint64_t v = 0; memcpy(&v, base + i * size_t(w), size_t(w)); off[i] = v; }
        if (type != 5) {                                     // uncompressed: copy only what is needed
            size_t end = off[n - 1];
            if (end > have || end > (256u << 20)) return false;
            buf.assign(base, base + end);
        } else if (off[n - 1] > have) return false;
        return true;
    }

    // Index of the entry with this namespace and path, or UINT32_MAX.
    uint32_t find(char ns, std::string_view path) const {
        uint32_t lo = 0, hi = entries_;
        while (lo < hi) {
            uint32_t m = lo + (hi - lo) / 2;
            Dirent d = dirent(m);
            if (d.ns < ns || (d.ns == ns && d.path < path)) lo = m + 1; else hi = m;
        }
        if (lo >= entries_) return UINT32_MAX;
        Dirent d = dirent(lo);
        return d.ns == ns && d.path == path ? lo : UINT32_MAX;
    }

    // File offset of an uncompressed blob (the embedded Xapian databases are stored this way); 0 if compressed.
    uint64_t raw_offset(uint32_t c, uint32_t blob) const {
        uint64_t o = rd<uint64_t>(cluster_ptr_ + 8ull * c);
        uint8_t info = p_[o];
        if ((info & 15) != 1 && (info & 15) != 0) return 0;
        size_t w = (info & 16) ? 8 : 4;
        uint64_t v = 0;
        memcpy(&v, p_ + o + 1 + w * blob, w);
        return o + 1 + v;
    }

private:
    template <class T> T rd(size_t o) const { T v; memcpy(&v, p_ + o, sizeof v); return v; }
    FileMap map_;
    size_t size_ = 0;                                     // map_'s size and start
    const uint8_t* p_ = nullptr;
    uint32_t entries_ = 0, clusters_ = 0;
    uint64_t path_ptr_ = 0, cluster_ptr_ = 0, mime_ptr_ = 0;
    std::string uuid_;
    std::vector<std::string> mimes_;
};

}  // namespace lk

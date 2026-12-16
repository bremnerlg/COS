#pragma once
#include <cstddef>
#include <cstdint>
#include <list>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace lk {

template <class V>
class LruCache {
public:
    struct Stats { uint64_t hits = 0, misses = 0, entries = 0, bytes = 0, max_entries = 0, max_bytes = 0; };

    LruCache(size_t max_entries, size_t max_bytes) : max_entries_(max_entries), max_bytes_(max_bytes) {}

    std::shared_ptr<const V> get(const std::string& key) {
        std::lock_guard<std::mutex> g(mu_);
        auto it = map_.find(key);
        if (it == map_.end()) { misses_++; return {}; }
        order_.splice(order_.begin(), order_, it->second.it);
        hits_++;
        return it->second.value;
    }

    std::shared_ptr<const V> put(const std::string& key, std::shared_ptr<const V> value, size_t bytes) {
        std::lock_guard<std::mutex> g(mu_);
        auto it = map_.find(key);
        if (it != map_.end()) {
            bytes_ -= it->second.bytes;
            it->second.value = value;
            it->second.bytes = bytes;
            bytes_ += bytes;
            order_.splice(order_.begin(), order_, it->second.it);
            trim();
            return it->second.value;
        }
        order_.push_front(key);
        Entry e;
        e.value = std::move(value);
        e.bytes = bytes;
        e.it = order_.begin();
        bytes_ += bytes;
        auto [pos, _] = map_.emplace(key, std::move(e));
        trim();
        return pos->second.value;
    }

    Stats stats() const {
        std::lock_guard<std::mutex> g(mu_);
        return {hits_, misses_, map_.size(), bytes_, max_entries_, max_bytes_};
    }

private:
    struct Entry {
        std::shared_ptr<const V> value;
        size_t bytes = 0;
        std::list<std::string>::iterator it;
    };

    void trim() {
        while (!order_.empty() && (map_.size() > max_entries_ || (bytes_ > max_bytes_ && map_.size() > 1))) {
            const std::string& old = order_.back();
            auto it = map_.find(old);
            if (it == map_.end()) { order_.pop_back(); continue; }
            bytes_ -= it->second.bytes;
            map_.erase(it);
            order_.pop_back();
        }
    }

    mutable std::mutex mu_;
    size_t max_entries_;
    size_t max_bytes_;
    size_t bytes_ = 0;
    uint64_t hits_ = 0;
    uint64_t misses_ = 0;
    std::list<std::string> order_;
    std::unordered_map<std::string, Entry> map_;
};

}  // namespace lk

// platform.h: what the lookup tools do differently on Linux and Windows: read-only file mappings, a file descriptor at
// an offset, bit counts, and the local service lookupd offers (a Unix socket, or a named pipe on Windows).
#pragma once
#include <cstdint>
#include <cstring>
#include <iostream>
#include <string>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <fcntl.h>
#include <intrin.h>
#include <io.h>
#include <stdlib.h>
#include <vector>
#else
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <thread>
#include <unistd.h>
#endif

namespace lk {

// Call first in main. Windows: files are read and written byte for byte (its text mode turns \n into \r\n and stops
// reading at byte 0x1A). Linux: a client that goes away does not end the process.
inline void platform_init() {
#ifdef _WIN32
    _set_fmode(_O_BINARY);
#else
    signal(SIGPIPE, SIG_IGN);
#endif
}

inline int popcount64(uint64_t v) {
#ifdef _WIN32
    return int(__popcnt64(v));
#else
    return __builtin_popcountll(v);
#endif
}

// A whole file mapped read-only. p is null when it is not open (or empty).
struct FileMap {
    const uint8_t* p = nullptr;
    size_t n = 0;
    FileMap() = default;
    FileMap(const FileMap&) = delete;
    FileMap& operator=(const FileMap&) = delete;
    ~FileMap() { close(); }

    bool open(const std::string& file) {
        close();
#ifdef _WIN32
        HANDLE f = CreateFileA(file.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (f == INVALID_HANDLE_VALUE) return false;
        LARGE_INTEGER size{};
        if (GetFileSizeEx(f, &size) && size.QuadPart > 0) {
            if (HANDLE m = CreateFileMappingA(f, nullptr, PAGE_READONLY, 0, 0, nullptr)) {
                p = static_cast<const uint8_t*>(MapViewOfFile(m, FILE_MAP_READ, 0, 0, 0));
                CloseHandle(m);                              // the view keeps the mapping
            }
        }
        CloseHandle(f);
        if (p) n = size_t(size.QuadPart);
#else
        int fd = ::open(file.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd < 0) return false;
        struct stat st {};
        if (fstat(fd, &st) == 0 && st.st_size > 0) {
            void* m = mmap(nullptr, size_t(st.st_size), PROT_READ, MAP_SHARED, fd, 0);
            if (m != MAP_FAILED) { p = static_cast<const uint8_t*>(m); n = size_t(st.st_size); }
        }
        ::close(fd);
#endif
        return p != nullptr;
    }

    void close() {
        if (!p) return;
#ifdef _WIN32
        UnmapViewOfFile(p);
#else
        munmap(const_cast<uint8_t*>(p), n);
#endif
        p = nullptr; n = 0;
    }
};

// A read-only file descriptor of FILE standing at OFFSET (Xapian opens a database embedded in a ZIM file from one);
// -1 when it cannot be opened.
inline int open_at(const std::string& file, uint64_t offset) {
#ifdef _WIN32
    int fd = -1;
    if (_sopen_s(&fd, file.c_str(), _O_RDONLY | _O_BINARY | _O_NOINHERIT, _SH_DENYNO, 0) != 0) return -1;
    if (_lseeki64(fd, int64_t(offset), SEEK_SET) < 0) { _close(fd); return -1; }
#else
    int fd = ::open(file.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    if (lseek(fd, off_t(offset), SEEK_SET) < 0) { ::close(fd); return -1; }
#endif
    return fd;
}

// ---------------------------------------------------------------------------------------- the local service

#ifdef _WIN32

using Conn = HANDLE;                                     // one client
constexpr DWORD PIPE_BUFFER = 65536;                     // bytes buffered each way per client
constexpr DWORD PIPE_RETRY_MS = 200;                     // pause before trying again when Windows is out of resources

inline int64_t conn_read(Conn c, char* buf, size_t n) {
    DWORD got = 0;
    return ReadFile(c, buf, DWORD(n), &got, nullptr) ? int64_t(got) : -1;
}
inline int64_t conn_write(Conn c, const char* buf, size_t n) {
    DWORD put = 0;
    return WriteFile(c, buf, DWORD(n), &put, nullptr) ? int64_t(put) : -1;
}
inline void conn_close(Conn c) { DisconnectNamedPipe(c); CloseHandle(c); }

// A named pipe only this user can open, and only from this computer.
class Listener {
public:
    enum class Opened { yes, already_running, failed };

    Opened open(const std::string& name) {
        name_ = name;
        std::string sddl = "D:P(A;;GA;;;" + user_sid() + ")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl.c_str(), SDDL_REVISION_1, &descriptor_, nullptr)) {
            std::cerr << "pipe access list: error " << GetLastError() << "\n"; return Opened::failed;
        }
        next_ = instance(true);
        if (next_ != INVALID_HANDLE_VALUE) return Opened::yes;
        DWORD e = GetLastError();                        // the first instance is refused while another daemon has the name
        if (e == ERROR_ACCESS_DENIED || e == ERROR_PIPE_BUSY) return Opened::already_running;
        std::cerr << "pipe " << name << ": error " << e << "\n";
        return Opened::failed;
    }

    // Waits for the next client.
    bool accept(Conn& c) {
        for (;;) {
            if (next_ == INVALID_HANDLE_VALUE) next_ = instance(false);
            if (next_ == INVALID_HANDLE_VALUE) { Sleep(PIPE_RETRY_MS); continue; }
            bool connected = ConnectNamedPipe(next_, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED;
            Conn ready = next_;
            next_ = instance(false);                     // the next client finds a free instance at once
            if (connected) { c = ready; return true; }
            CloseHandle(ready);                          // that client left before it was served
        }
    }

    void remove() {}                                     // a pipe goes with its process

private:
    HANDLE instance(bool first) {
        SECURITY_ATTRIBUTES sa{sizeof sa, descriptor_, FALSE};
        return CreateNamedPipeA(name_.c_str(), PIPE_ACCESS_DUPLEX | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                                PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER, PIPE_BUFFER, 0, &sa);
    }
    static std::string user_sid() {
        std::string out;
        HANDLE token = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return out;
        DWORD size = 0;
        GetTokenInformation(token, TokenUser, nullptr, 0, &size);
        std::vector<char> buf(size);
        char* text = nullptr;
        if (GetTokenInformation(token, TokenUser, buf.data(), size, &size) &&
            ConvertSidToStringSidA(reinterpret_cast<TOKEN_USER*>(buf.data())->User.Sid, &text)) { out = text; LocalFree(text); }
        CloseHandle(token);
        return out;
    }
    std::string name_;
    PSECURITY_DESCRIPTOR descriptor_ = nullptr;          // kept for the life of the daemon
    HANDLE next_ = INVALID_HANDLE_VALUE;
};

#else

using Conn = int;                                        // one client

inline int64_t conn_read(Conn c, char* buf, size_t n) { return read(c, buf, n); }
inline int64_t conn_write(Conn c, const char* buf, size_t n) {
    ssize_t w;
    do w = write(c, buf, n); while (w < 0 && errno == EINTR);
    return w;
}
inline void conn_close(Conn c) { ::close(c); }

// A Unix socket only this user can open.
class Listener {
public:
    enum class Opened { yes, already_running, failed };

    Opened open(const std::string& path) {
        path_ = path;
        fd_ = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        sockaddr_un ad{};
        ad.sun_family = AF_UNIX;
        if (path.size() >= sizeof ad.sun_path) { std::cerr << "socket path too long\n"; return Opened::failed; }
        strcpy(ad.sun_path, path.c_str());
        int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);      // another daemon already listening: leave its socket alone
        bool live = probe >= 0 && connect(probe, reinterpret_cast<sockaddr*>(&ad), sizeof ad) == 0;
        if (probe >= 0) ::close(probe);
        if (live) return Opened::already_running;
        unlink(path.c_str());
        umask(077);
        if (bind(fd_, reinterpret_cast<sockaddr*>(&ad), sizeof ad) || listen(fd_, 64)) { perror("bind"); return Opened::failed; }
        return Opened::yes;
    }

    // Waits for the next client; false when the socket is gone.
    bool accept(Conn& c) {
        for (;;) {
            c = ::accept(fd_, nullptr, nullptr);
            if (c >= 0) return true;
            if (errno == EMFILE || errno == ENFILE || errno == ENOBUFS || errno == ENOMEM) { std::this_thread::sleep_for(std::chrono::milliseconds(200)); continue; }
            if (errno == EINTR || errno == ECONNABORTED || errno == EPROTO) continue;
            return false;
        }
    }

    void remove() { unlink(path_.c_str()); }

private:
    std::string path_;
    int fd_ = -1;
};

#endif

}  // namespace lk

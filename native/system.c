#ifndef __APPLE__
#define _GNU_SOURCE
#endif
// System libraries for TLS, the PKCE hash, and POSIX calls missing in std.sys.
// All request fields are borrowed for exactly one synchronous transfer.
#include <curl/curl.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

int holmes_sha256(const unsigned char *p, size_t n, unsigned char *out, size_t cap) {
    if (cap != 32 || n > UINT32_MAX) return 0;
#ifdef __APPLE__
    return CC_SHA256(p, (CC_LONG)n, out) != NULL;
#else
    return SHA256(p, n, out) != NULL;
#endif
}

int holmes_private(int fd) { return fchmod(fd, 0700); }
int holmes_ready(int fd, int ms) {
    struct pollfd f = { .fd = fd, .events = POLLIN };
    return poll(&f, 1, ms);
}

struct sink { unsigned char *data; size_t len, cap; };
static size_t collect(char *data, size_t size, size_t n, void *ctx) {
    struct sink *s = ctx;
    if (!size || n > (s->cap - s->len) / size) return 0;
    memcpy(s->data + s->len, data, n * size);
    s->len += n * size;
    return n * size;
}

// No redirects, retries or shell arguments. Keep a TLS failure distinguishable
// from an HTTP refusal so an unconfirmed post is never sent a second time.
int holmes_https(const char *url, const char *authorization,
                 const unsigned char *data, size_t n, unsigned char *out,
                 size_t cap, uint64_t *written) {
    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return 0;
    CURL *c = curl_easy_init();
    long status = 0;
    struct sink s = {out, 0, cap};
    struct curl_slist *headers = NULL;
    if (!c) goto done;
    if (*authorization) {
        if (strpbrk(authorization, "\r\n")) goto done;
        headers = curl_slist_append(NULL, authorization);
        if (!headers) goto done;
    }
    if (n) {
        struct curl_slist *h = curl_slist_append(headers, *authorization ?
            "Content-Type: application/json" : "Content-Type: application/x-www-form-urlencoded");
        if (!h) goto done;
        headers = h;
    }
#define SET(opt, value) if (curl_easy_setopt(c, CURLOPT_##opt, value) != CURLE_OK) goto done
    SET(URL, url);
    SET(HTTPHEADER, headers);
    SET(TIMEOUT, 20L);
    SET(NOSIGNAL, 1L);
    SET(WRITEFUNCTION, collect);
    SET(WRITEDATA, &s);
    if (n) {
        SET(POSTFIELDSIZE_LARGE, (curl_off_t)n);
        SET(POSTFIELDS, data);
    }
    if (curl_easy_perform(c) == CURLE_OK &&
        curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK) {
        *written = s.len;
    } else status = 0;
done:
    if (c) curl_easy_cleanup(c);
    curl_slist_free_all(headers);
    curl_global_cleanup();
    return (int)status;
}

// One private, length-prefixed channel to the bundled settings worker. Only
// the Blood server handles HTTP. The worker inherits no listening sockets.
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/wait.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
extern char **environ;
static int channel_fd = -1;
static pid_t channel_pid;

static int executable_path(char *resolved) {
    char exe[PATH_MAX];
#ifdef __APPLE__
    uint32_t size = sizeof exe;
    if (_NSGetExecutablePath(exe, &size)) return 0;
#else
    ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
    if (n < 0) return 0;
    exe[n] = 0;
#endif
    return realpath(exe, resolved) != NULL;
}

int holmes_executable(unsigned char *out, size_t cap) {
    char resolved[PATH_MAX];
    if (!executable_path(resolved)) return 0;
    size_t len = strlen(resolved);
    if (len > cap) return 0;
    memcpy(out, resolved, len);
    return (int)len;
}

static int start_channel_worker(void) {
    char resolved[PATH_MAX], script[PATH_MAX];
    if (!executable_path(resolved)) return 0;
    char *sep = strrchr(resolved, '/');
    if (!sep) return 0;
    *sep = 0;
    if (snprintf(script, sizeof script, "%s/channels/src/worker.ts", resolved) >= (int)sizeof script ||
        access(script, R_OK)) return 0;
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return 0;
    posix_spawn_file_actions_t acts;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_init(&acts);
    posix_spawnattr_init(&attr);
#ifdef __APPLE__
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT);
#endif
    posix_spawn_file_actions_adddup2(&acts, pair[1], STDIN_FILENO);
    posix_spawn_file_actions_adddup2(&acts, pair[1], STDOUT_FILENO);
#ifndef __APPLE__
    posix_spawn_file_actions_addclosefrom_np(&acts, 3);
#endif
    char *argv[] = {"bun", "--no-env-file", "--no-install", script, NULL};
    int result = posix_spawnp(&channel_pid, "bun", &acts, &attr, argv, environ);
    posix_spawn_file_actions_destroy(&acts);
    posix_spawnattr_destroy(&attr);
    close(pair[1]);
    if (result) { close(pair[0]); return 0; }
    channel_fd = pair[0];
    return 1;
}

static int transfer_frame(void *buf, size_t len, int writing) {
    unsigned char *ptr = buf;
    while (len) {
        struct pollfd ready = { .fd = channel_fd, .events = writing ? POLLOUT : POLLIN };
        if (poll(&ready, 1, 60000) <= 0) return 0;
        ssize_t done = writing ? send(channel_fd, ptr, len, MSG_NOSIGNAL) : read(channel_fd, ptr, len);
        if (done < 0 && errno == EINTR) continue;
        if (done <= 0) return 0;
        ptr += done;
        len -= done;
    }
    return 1;
}

int holmes_control(const unsigned char *data, size_t n, unsigned char *out, size_t cap) {
    if (!n || n > 131072 || (channel_fd < 0 && !start_channel_worker())) return 0;
    uint32_t length = (uint32_t)n;
    if (transfer_frame(&length, sizeof length, 1) && transfer_frame((void *)data, n, 1) &&
        transfer_frame(&length, sizeof length, 0) && length > 0 && length <= cap &&
        transfer_frame(out, length, 0)) return (int)length;
    close(channel_fd);
    channel_fd = -1;
    if (waitpid(channel_pid, NULL, WNOHANG) == 0) {
        kill(channel_pid, SIGKILL);
        waitpid(channel_pid, NULL, 0);
    }
    return 0;
}

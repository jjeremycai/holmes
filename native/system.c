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

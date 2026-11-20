#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define TYPE "_anton._tcp"
#define DOMAIN "local."
#define CAP 64
#define PENDING 8
#define TIMEOUT_MS 3000

struct browser;
struct entry {
  struct browser *owner;
  DNSServiceRef resolve;
  uint32_t interface;
  unsigned long id;
  long long deadline;
  char name[64];
  bool complete, visible;
};
struct browser {
  struct entry entries[CAP];
  unsigned long serial;
  bool failed;
};

static long long now_ms(void) {
  struct timespec t;
  if (clock_gettime(CLOCK_MONOTONIC, &t)) return -1;
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* Each frame fits PIPE_BUF; a stalled reader ends the entire feed. */
static void emit(struct browser *b, const char *frame, size_t length) {
  ssize_t n;
  do { n = write(STDOUT_FILENO, frame, length); } while (n < 0 && errno == EINTR);
  if (n < 0 || (size_t)n != length) b->failed = true;
}

static void remove_entry(struct entry *e, bool notify) {
  if (e->resolve) DNSServiceRefDeallocate(e->resolve);
  if (notify && e->visible) {
    char frame[64];
    int n = snprintf(frame, sizeof(frame), "remove\t%lu\n", e->id);
    emit(e->owner, frame, (size_t)n);
  }
  memset(e, 0, sizeof(*e));
}

static bool local_target(const char *s) {
  size_t n = strlen(s), label = 0;
  if (n < 8 || n > 254 || strcasecmp(s + n - 7, ".local.") != 0) return false;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = s[i];
    if (c == '.') {
      if (!label || s[i-1] == '-') return false;
      label = 0;
    } else {
      bool alnum = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
      if ((!alnum && (c != '-' || !label)) || ++label > 63) return false;
    }
  }
  return label == 0;
}

static void resolved(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface,
    DNSServiceErrorType error, const char *fullname, const char *target,
    uint16_t port, uint16_t txt_length, const unsigned char *txt, void *context) {
  (void)flags; (void)fullname; (void)txt_length; (void)txt;
  struct entry *e = context;
  if (e->resolve != ref || e->complete || e->owner->failed) return;
  e->complete = true;
  if (error || interface != e->interface || !port || !target || !local_target(target)) return;
  char frame[384];
  int n = snprintf(frame, sizeof(frame), "upsert\t%lu\t%.*s\t%u\n", e->id,
      (int)strlen(target) - 1, target, (unsigned)ntohs(port));
  emit(e->owner, frame, (size_t)n);
  e->visible = !e->owner->failed;
}

static void browsed(DNSServiceRef ref, DNSServiceFlags flags, uint32_t interface,
    DNSServiceErrorType error, const char *name, const char *type,
    const char *domain, void *context) {
  (void)ref;
  struct browser *b = context;
  if (error) { b->failed = true; return; }
  if (b->failed || !interface || !name || !*name || strlen(name) >= 64 ||
      !type || !domain || (strcmp(type, TYPE) && strcmp(type, TYPE ".")) || strcmp(domain, DOMAIN)) return;
  struct entry *slot = NULL;
  unsigned pending = 0;
  for (size_t i = 0; i < CAP; i++) {
    struct entry *e = &b->entries[i];
    if (e->resolve) pending++;
    if (!e->id) { if (!slot) slot = e; }
    else if (e->interface == interface && !strcmp(e->name, name)) {
      if (!(flags & kDNSServiceFlagsAdd)) remove_entry(e, true);
      return;
    }
  }
  if (!(flags & kDNSServiceFlagsAdd) || !slot || pending >= PENDING) return;
  long long now = now_ms();
  if (now < 0 || b->serial == ~0UL) { b->failed = true; return; }
  slot->owner = b;
  slot->id = ++b->serial;
  slot->interface = interface;
  slot->deadline = now + TIMEOUT_MS;
  strcpy(slot->name, name);
  if (DNSServiceResolve(&slot->resolve, 0, interface, name, type, domain, resolved, slot)) {
    memset(slot, 0, sizeof(*slot));
  }
}

int main(void) {
  /* A future launcher must supply private stdin and a bounded stdout reader. */
  struct stat input, output;
  if (fstat(STDIN_FILENO, &input) || !S_ISFIFO(input.st_mode) ||
      fstat(STDOUT_FILENO, &output) || !S_ISFIFO(output.st_mode)) return 1;
  struct pollfd parent = {STDIN_FILENO, POLLIN, 0};
  if (poll(&parent, 1, 0) != 0) return 1;
  int flags = fcntl(STDOUT_FILENO, F_GETFL);
  if (flags < 0 || fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) < 0 ||
      signal(SIGPIPE, SIG_IGN) == SIG_ERR) return 1;
  struct browser b = {0};
  DNSServiceRef browse;
  if (DNSServiceBrowse(&browse, 0, 0, TYPE, DOMAIN, browsed, &b)) return 1;
  while (!b.failed) {
    struct pollfd fds[2 + PENDING] = {{STDIN_FILENO, POLLIN, 0},
        {DNSServiceRefSockFD(browse), POLLIN, 0}};
    struct entry *owners[PENDING];
    unsigned long ids[PENDING];
    nfds_t count = 2;
    long long now = now_ms();
    if (now < 0 || fds[1].fd < 0) { b.failed = true; break; }
    for (size_t i = 0; i < CAP; i++) {
      struct entry *e = &b.entries[i];
      if (!e->resolve) continue;
      if (now >= e->deadline) { remove_entry(e, false); continue; }
      int fd = DNSServiceRefSockFD(e->resolve);
      if (fd < 0) { remove_entry(e, false); continue; }
      owners[count-2] = e;
      ids[count-2] = e->id;
      fds[count++] = (struct pollfd){fd, POLLIN, 0};
    }
    int ready = poll(fds, count, count > 2 ? 100 : -1);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) { b.failed = true; break; }
    if (fds[0].revents) break;
    if (fds[1].revents && (!(fds[1].revents & POLLIN) || DNSServiceProcessResult(browse))) b.failed = true;
    for (nfds_t i = 2; i < count && !b.failed; i++) {
      struct entry *e = owners[i-2];
      /* Processing browse events may have canceled or reused this slot. */
      if (!fds[i].revents || e->id != ids[i-2] || !e->resolve) continue;
      if (!(fds[i].revents & POLLIN) || DNSServiceProcessResult(e->resolve)) e->complete = true;
      if (e->complete) {
        DNSServiceRefDeallocate(e->resolve);
        e->resolve = NULL;
        if (!e->visible) remove_entry(e, false);
      }
    }
  }
  for (size_t i = 0; i < CAP; i++) remove_entry(&b.entries[i], false);
  DNSServiceRefDeallocate(browse);
  if (b.failed) fputs("Anton Bonjour browser stopped\n", stderr);
  return b.failed ? 1 : 0;
}

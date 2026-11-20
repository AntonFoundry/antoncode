/* Exercise callbacks directly. Never call the native browser entry point. */
#include <assert.h>
#include <stdlib.h>
#define DNSServiceBrowse forbidden_browse
#define DNSServiceProcessResult forbidden_process
#define DNSServiceRefSockFD forbidden_socket
#define DNSServiceResolve fake_resolve
#define DNSServiceRefDeallocate fake_deallocate
#define main unused_native_main
#include "../macos/bonjour-browser.c"
#undef main

DNSServiceErrorType forbidden_browse(DNSServiceRef *ref, DNSServiceFlags flags,
    uint32_t interface, const char *type, const char *domain, DNSServiceBrowseReply reply,
    void *context) {
  (void)ref; (void)flags; (void)interface; (void)type; (void)domain; (void)reply; (void)context;
  abort();
}
DNSServiceErrorType forbidden_process(DNSServiceRef ref) { (void)ref; abort(); }
int forbidden_socket(DNSServiceRef ref) { (void)ref; abort(); }

static unsigned resolves, closes;
DNSServiceErrorType fake_resolve(DNSServiceRef *ref, DNSServiceFlags flags,
    uint32_t interface, const char *name, const char *type, const char *domain,
    DNSServiceResolveReply reply, void *context) {
  (void)flags; (void)interface; (void)name; (void)type; (void)domain;
  (void)reply; (void)context;
  *ref = malloc(1);
  assert(*ref);
  resolves++;
  return 0;
}
void fake_deallocate(DNSServiceRef ref) { closes++; free(ref); }

int main(void) {
  struct browser b = {0};
  int pipe_fds[2];
  assert(pipe(pipe_fds) == 0);
  assert(dup2(pipe_fds[1], STDOUT_FILENO) == STDOUT_FILENO);
  close(pipe_fds[1]);
  assert(local_target("machine.LOCAL."));
  assert(!local_target(".local.") && !local_target("-bad.local.") && !local_target("x.example."));
  browsed(NULL, kDNSServiceFlagsAdd, 1, 0, "display", TYPE, DOMAIN, &b);
  browsed(NULL, kDNSServiceFlagsAdd, 1, 0, "display", TYPE ".", DOMAIN, &b);
  assert(resolves == 1);
  struct entry *e = &b.entries[0];
  resolved(e->resolve, 0, 1, 0, "ignored", "machine.local.", htons(43742), 6,
      (const unsigned char *)"secret", e);
  browsed(NULL, 0, 1, 0, "display", TYPE, DOMAIN, &b);
  assert(closes == 1 && !e->id);
  browsed(NULL, kDNSServiceFlagsAdd, 1, 0, "display", TYPE, DOMAIN, &b);
  assert(e->id == 2);
  for (unsigned i = 2; i <= PENDING + 1; i++)
    browsed(NULL, kDNSServiceFlagsAdd, i, 0, "display", TYPE, DOMAIN, &b);
  assert(resolves == PENDING + 1);
  for (size_t i = 0; i < CAP; i++) remove_entry(&b.entries[i], false);
  assert(closes == resolves && !b.failed);
  close(STDOUT_FILENO);
  char output[128] = {0};
  assert(read(pipe_fds[0], output, sizeof(output)-1) > 0);
  assert(!strcmp(output, "upsert\t1\tmachine.local\t43742\nremove\t1\n"));
  close(pipe_fds[0]);
  assert(!b.failed);
  emit(&b, "x", 1);
  assert(b.failed);
  return 0;
}

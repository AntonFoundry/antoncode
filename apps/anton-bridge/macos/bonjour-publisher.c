#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void registered(DNSServiceRef ref, DNSServiceFlags flags,
    DNSServiceErrorType error, const char *name, const char *type,
    const char *domain, void *context) {
  (void)ref; (void)flags; (void)name; (void)type; (void)domain;
  *(DNSServiceErrorType *)context = error;
}

int main(int argc, char **argv) {
  char *end;
  if (argc != 2 || !argv[1][0]) return 2;
  long port = strtol(argv[1], &end, 10);
  if (*end || port < 1 || port > 65535) return 2;
  DNSServiceRef service;
  DNSServiceErrorType callback_error = kDNSServiceErr_NoError;
  DNSServiceErrorType error = DNSServiceRegister(&service, 0, 0, NULL,
      "_anton._tcp", "local.", NULL, htons((unsigned short)port), 0,
      NULL, registered, &callback_error);
  if (error != kDNSServiceErr_NoError) goto failed;
  struct pollfd fds[] = {{STDIN_FILENO, POLLIN, 0},
                        {DNSServiceRefSockFD(service), POLLIN, 0}};
  for (;;) {
    if (poll(fds, 2, -1) < 0) {
      if (errno == EINTR) continue;
      perror("Anton Bonjour publisher poll");
      DNSServiceRefDeallocate(service);
      return 1;
    }
    // The bridge never writes. Readability or hangup ends registration.
    if (fds[0].revents) break;
    if (fds[1].revents & POLLIN) {
      error = DNSServiceProcessResult(service);
      if (!error) error = callback_error;
      if (error) break;
    } else if (fds[1].revents) {
      error = kDNSServiceErr_Unknown;
      break;
    }
  }
  DNSServiceRefDeallocate(service);
  if (!error) return 0;
failed:
  fprintf(stderr, "Anton Bonjour registration failed (%d)\n", (int)error);
  return 1;
}

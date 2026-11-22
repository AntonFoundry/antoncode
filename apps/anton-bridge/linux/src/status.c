/* Bridge status polling. Decision thresholds match AntonCore so a Linux shell
 * produces the same tray states and recovery timing as the Mac shell. */
#include "status.h"

#include <curl/curl.h>
#include <math.h>
#include <string.h>

#define FAILURE_THRESHOLD 3
#define RECOVERY_AFTER_SECONDS 60.0
#define MAX_BACKOFF_SECONDS 30.0

static char *status_url;
static AppIndicator *tray_ref;
static AppIndicatorStatus tray_healthy;
static AppIndicatorStatus tray_attention;
static int poll_streak;
static int running;
static int g_poll_active;

int anton_apply_poll(int streak, int is_running) {
  (void)streak;
  return is_running ? 1 : 0;
}

int anton_should_escalate(int state, int user_stopped, int recovery_mode,
                          double stopped_since, double now) {
  if (state == 1 || user_stopped || recovery_mode || stopped_since <= 0) return 0;
  return (now - stopped_since) > RECOVERY_AFTER_SECONDS;
}

double anton_restart_backoff(int death_count) {
  double value = pow(2.0, (double)death_count);
  return value < MAX_BACKOFF_SECONDS ? value : MAX_BACKOFF_SECONDS;
}

/* Failure streak: three consecutive failures mark the Harness stopped; one
 * failure during a restart leaves the icon unchanged. */
static int apply_failure(int state, int streak, int *out_streak) {
  int next = streak + 1;
  *out_streak = next;
  return next >= FAILURE_THRESHOLD ? 0 : state;
}

static size_t discard_body(char *ptr, size_t size, size_t nmemb, void *userdata) {
  (void)userdata;
  return size * nmemb;
}

static gboolean poll_cb(gpointer data) {
  (void)data;
  CURL *curl = curl_easy_init();
  if (curl == NULL) return TRUE;
  long status = 0;
  curl_easy_setopt(curl, CURLOPT_URL, status_url);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 2L);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, discard_body);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
  curl_easy_perform(curl);
  curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
  if (status >= 200 && status < 300) {
    poll_streak = 0;
    running = anton_apply_poll(poll_streak, 1);
    app_indicator_set_status(tray_ref, tray_healthy);
  } else {
    running = apply_failure(running, poll_streak, &poll_streak);
    app_indicator_set_status(tray_ref, tray_attention);
  }
  curl_easy_cleanup(curl);
  return g_poll_active ? TRUE : FALSE;
}

void anton_status_start(const char *bridge_url, AppIndicator *tray,
                        AppIndicatorStatus healthy, AppIndicatorStatus attention) {
  size_t len = strlen(bridge_url) + strlen("/bridge/api/status") + 1;
  status_url = g_malloc(len);
  g_snprintf(status_url, len, "%s/bridge/api/status", bridge_url);
  tray_ref = tray;
  tray_healthy = healthy;
  tray_attention = attention;
  g_poll_active = 1;
  g_timeout_add_seconds(2, poll_cb, NULL);
}

void anton_status_stop(void) {
  g_poll_active = 0;
  g_free(status_url);
  status_url = NULL;
}

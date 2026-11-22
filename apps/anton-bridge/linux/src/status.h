#ifndef ANTON_LINUX_STATUS_H
#define ANTON_LINUX_STATUS_H

#include <glib.h>
#include <libayatana-appindicator/app-indicator.h>

/* Start a 2 s poll of GET /bridge/api/status. Consecutive failures and the
 * escalation/backoff decisions mirror AntonCore's rule values exactly. */
void anton_status_start(const char *bridge_url, AppIndicator *tray,
                        AppIndicatorStatus healthy, AppIndicatorStatus attention);
void anton_status_stop(void);

/* Pure rules ported from AntonCore; exported for the unit checks. */
int anton_apply_poll(int streak, int running);
int anton_should_escalate(int state, int user_stopped, int recovery_mode,
                          double stopped_since, double now);
double anton_restart_backoff(int death_count);

#endif

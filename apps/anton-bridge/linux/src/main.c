/* Thin Linux shell: WebKitGTK window and StatusNotifier tray for Anton.
 * The bridge is the only supervisor; this file owns no restart logic. */
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <libayatana-appindicator/app-indicator.h>

#include "status.h"

#define DEFAULT_BRIDGE_URL "http://127.0.0.1:3742"

static const char *bridge_url(void) {
  const char *configured = g_getenv("ANTON_BRIDGE_URL");
  return configured != NULL && configured[0] != '\0' ? configured : DEFAULT_BRIDGE_URL;
}

/* Window keeps running in the tray after the user closes it. */
static gboolean on_delete(GtkWidget *widget, GdkEvent *event, gpointer data) {
  (void)event;
  (void)data;
  gtk_widget_hide(widget);
  return TRUE;
}

static void on_open(GtkWidget *widget, gpointer data) {
  (void)widget;
  gtk_widget_show_all(GTK_WIDGET(data));
}

static void on_quit(GtkWidget *widget, gpointer data) {
  (void)widget;
  (void)data;
  gtk_main_quit();
}

int main(int argc, char **argv) {
  gtk_init(&argc, &argv);

  GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title(GTK_WINDOW(window), "Anton");
  gtk_window_set_default_size(GTK_WINDOW(window), 1280, 820);
  g_signal_connect(window, "delete-event", G_CALLBACK(on_delete), NULL);

  WebKitWebView *view = WEBKIT_WEB_VIEW(webkit_web_view_new());
  webkit_web_view_load_uri(view, bridge_url());
  gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));

  AppIndicator *tray = app_indicator_new("anton", "anton", APP_INDICATOR_CATEGORY_APPLICATION_STATUS);
  app_indicator_set_status(tray, APP_INDICATOR_STATUS_ACTIVE);

  GtkMenu *menu = GTK_MENU(gtk_menu_new());
  GtkWidget *open_item = gtk_menu_item_new_with_label("Open Anton");
  GtkWidget *quit_item = gtk_menu_item_new_with_label("Quit");
  gtk_menu_shell_append(GTK_MENU_SHELL(menu), open_item);
  gtk_menu_shell_append(GTK_MENU_SHELL(menu), quit_item);
  gtk_widget_show_all(GTK_WIDGET(menu));
  g_signal_connect(open_item, "activate", G_CALLBACK(on_open), window);
  g_signal_connect(quit_item, "activate", G_CALLBACK(on_quit), NULL);
  app_indicator_set_menu(tray, menu);

  /* Poll loop lives in status.c; it applies the shared supervision rules. */
  anton_status_start(bridge_url(), tray, APP_INDICATOR_STATUS_ACTIVE, APP_INDICATOR_STATUS_ATTENTION);

  gtk_widget_show_all(window);
  gtk_main();
  anton_status_stop();
  return 0;
}

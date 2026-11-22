# Anton Linux shell prototype

A thin GTK shell that shows the bridge Web UI in a WebKitGTK window and exposes Open/Quit from a StatusNotifier tray icon. It contains no supervision logic: `src/status.c` polls the bridge and ports the rule constants from `../macos/AntonCore/Sources/AntonCore/CoreSupervision.swift` so tray states match the Mac shell.

## Prerequisites

On Debian/Ubuntu:

```sh
sudo apt install libgtk-3-dev libwebkit2gtk-4.0-dev libayatana-appindicator3-dev libcurl4-openssl-dev meson
```

On Fedora:

```sh
sudo dnf install gtk3-devel webkit2gtk4.0-devel libayatana-appindicator3-devel libcurl-devel meson
```

## Validation and build

Run `sh check.sh` first. It reports each missing dependency and exits non-zero without attempting a build. When all dependencies are present, build with:

```sh
meson setup build
meson compile -C build
```

The binary uses `ANTON_BRIDGE_URL` when set and otherwise `http://127.0.0.1:3742`. It does not start the bridge; launch the bridge as documented in `../README.md` before opening the window.

## Status

This is a scaffold. The window, tray and status-rule ports are source-complete, but no rendering test has run on a Linux desktop. The WebKitGTK cookie store is separate from other browsers, so the first launch signs in again, as on the Mac shell.

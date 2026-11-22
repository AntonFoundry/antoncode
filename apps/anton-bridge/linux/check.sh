#!/bin/sh
# Offline dependency check for the Linux shell. Does not compile or install.
set -eu

missing=0
for pkg in gtk+-3.0 webkit2gtk-4.0 ayatana-appindicator3-0.1 libcurl; do
  if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists "$pkg"; then
    echo "ok: $pkg $(pkg-config --modversion "$pkg")"
  else
    echo "missing: $pkg — install the dependencies in README.md" >&2
    missing=1
  fi
done
if ! command -v meson >/dev/null 2>&1; then
  echo "missing: meson — install with 'python3 -m pip install meson'" >&2
  missing=1
fi
if [ "$missing" -ne 0 ]; then
  echo "Linux shell dependencies are incomplete; no build was attempted." >&2
  exit 1
fi
echo "All Linux shell dependencies are present; 'meson setup build && meson compile -C build' can build the prototype."

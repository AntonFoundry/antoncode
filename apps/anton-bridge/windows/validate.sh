#!/bin/sh
# Offline validation for the Windows shell scaffold. No cargo build, no MSBuild.
set -eu
cd "$(dirname "$0")"

fail=0
check_file() {
  if [ -f "$1" ]; then echo "ok: $1"; else echo "missing: $1" >&2; fail=1; fi
}
check_file Cargo.toml
check_file src/main.rs
check_file README.md

python3 - <<'PY'
import sys
try:
    import tomllib
except ImportError:
    print("skip: Python tomllib unavailable (needs Python 3.11+)")
    sys.exit(0)
with open('Cargo.toml', 'rb') as f:
    manifest = tomllib.load(f)
binaries = manifest.get('bin', [])
assert binaries and binaries[0].get('path') == 'src/main.rs', 'bin path must be src/main.rs'
deps = manifest.get('target', {}).get("cfg(windows)", {}).get('dependencies', {})
for name in ('webview2', 'windows'):
    assert name in deps, f'missing dependency: {name}'
print('ok: Cargo.toml parses and declares the Windows shell binary and dependencies')
PY
[ "$?" -eq 0 ] || fail=1

if command -v rustfmt >/dev/null 2>&1; then
  rustfmt --edition 2021 --check src/main.rs || { echo "rustfmt check failed" >&2; fail=1; }
  echo "ok: rustfmt parsed src/main.rs"
else
  echo "skip: rustfmt unavailable; run 'rustup component add rustfmt' locally"
fi

if [ "$fail" -ne 0 ]; then
  echo "Windows shell validation failed." >&2
  exit 1
fi
echo "Windows shell scaffold validates offline; no Windows build was attempted."

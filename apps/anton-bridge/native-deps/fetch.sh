#!/bin/sh
# Print the planned native dependency artifacts for an Anton target.
# Dry-run by default: no network, no writes. --download is a scaffold that
# refuses to run until every artifact has a real sha256 pin in the manifest.

set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
MANIFEST="$DIR/manifest.json"
PINS="$DIR/sha256-pins.json"
DOWNLOAD=0
TARGETS=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --download) DOWNLOAD=1 ;;
    --target) shift; TARGETS="${TARGETS:+$TARGETS }$1" ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$TARGETS" ] || TARGETS="linux-amd64 linux-arm64 windows-amd64"

python3 - "$MANIFEST" "$PINS" "$DOWNLOAD" $TARGETS <<'PY'
import json, sys, pathlib
manifest_path, pins_path, download, *targets = sys.argv[1:]
m = json.loads(pathlib.Path(manifest_path).read_text())

def entries(t):
    """Return (artifact, sha256, source, kind) for every dependency of a target."""
    cfg = m['targets'][t]
    out = []
    onnx = cfg.get('onnxRuntime', {})
    if onnx.get('artifact'):
        out.append((onnx['artifact'], onnx.get('sha256'), onnx.get('source', ''), 'fetch'))
    for a in cfg.get('models', {}).get('artifacts', []):
        out.append((a, cfg['models'].get('sha256'), 'bundled in c0ntext.app', 'bundled'))
    shell = cfg.get('shell', {})
    if isinstance(shell.get('runtime'), dict):
        rt = shell['runtime']
        if rt.get('artifact'):
            out.append((rt['artifact'], rt.get('sha256'), rt.get('source', ''), 'fetch'))
    pkgs = shell.get('packages') or {}
    for manager, names in pkgs.items():
        for a in names:
            out.append((f'{manager}:{a}', 'system-package', manager, 'system'))
    rip = cfg.get('ripwire', {})
    if rip.get('asset'):
        out.append((rip['asset'], rip.get('sha256'), rip.get('source', ''), 'fetch'))
    return out

def pinned(sha):
    return isinstance(sha, str) and len(sha) == 64 and all(c in '0123456789abcdef' for c in sha.lower())

all_entries = []
for t in targets:
    if t not in m['targets']:
        print(f'unknown target: {t}', file=sys.stderr); sys.exit(2)
    print(f'== {t}')
    for artifact, sha, source, kind in entries(t):
        state = f'status={kind} sha256={sha}' if pinned(sha) else f'status={kind} sha256=UNPINNED'
        if kind == 'system' or kind == 'bundled': state = f'status={kind}'
        print(f'  {artifact}\n    source: {source or "bundled"}\n    {state}')
        if kind == 'fetch' and not pinned(sha):
            all_entries.append((t, artifact, sha))

if download != '1':
    print('\nDRY RUN: no network calls, no writes.')
    print('Manifest pins must be filled before --download is allowed.')
    sys.exit(0)

pins = json.loads(pathlib.Path(pins_path).read_text()) if pathlib.Path(pins_path).exists() else {}
missing = [f'{t}:{a}' for t, a, sha in all_entries if not pins.get(f'{t}:{a}')]
if missing:
    print('refusing --download; missing sha256 pins for:', ', '.join(missing), file=sys.stderr)
    sys.exit(1)
print('checksums pinned; download implementation is a follow-up (no network performed here).')
PY

#!/bin/sh
# Assemble a Linux Anton distribution from already-built artifacts.
# NO network calls, NO compilation: every input is supplied in a staging dir.

set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$DIR/packaging-common.sh"

STAGING=""
OUTPUT=""
TARGET="linux-amd64"
VERIFY_ONLY=0
STRICT_ARCH=0

usage() {
  cat <<EOF
Usage: $0 --staging DIR --output DIR [--target linux-amd64|linux-arm64] [options]

Options:
  --staging DIR        directory holding the already-built input artifacts
  --output DIR         directory to write the assembled opt/anton tree into
  --target TARGET      linux-amd64 (default) or linux-arm64
  --verify-only        validate an existing --output tree; do not assemble
  --strict-arch        fail if a binary's format cannot be checked
  --help               show this help

Input staging contract (all required, non-empty):
  anton-bridge              compiled bridge binary for the target
  node/bin/node             Node runtime for the target
  harness/                  harness lib tree (must contain apps/cli/lib/bin.js)
  c0ntext-engine            cross-compiled c0ntext engine
  c0ntext-models/           model dirs (bge-small-en-v1.5, ms-marco-MiniLM-L-6-v2)
  ripwire-<target>          ripwire binary for the target
  anton-shell               native WebKitGTK shell binary

Output layout: <output>/opt/anton/{bin,lib,share/c0ntext,share/applications} plus
ANTON-LAUNCHER (a POSIX launcher script) and MANIFEST.sha256.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --staging) shift; STAGING=${1:-} ;;
    --output) shift; OUTPUT=${1:-} ;;
    --target) shift; TARGET=${1:-} ;;
    --verify-only) VERIFY_ONLY=1 ;;
    --strict-arch) STRICT_ARCH=1; PKG_STRICT_ARCH=1 ;;
    --help) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
PKG_STRICT_ARCH=$STRICT_ARCH

[ -n "$STAGING" ] || pkg_fail "--staging is required"
[ -n "$OUTPUT" ] || pkg_fail "--output is required"
case "$TARGET" in linux-amd64|linux-arm64) ;; *) pkg_fail "unsupported target: $TARGET" ;; esac
[ -d "$STAGING" ] || pkg_fail "staging directory does not exist: $STAGING"

ARCH_EXPECT="$TARGET"

# Verify the input staging tree before doing anything else.
check_inputs() {
  problems=0
  pkg_log "== checking input staging tree: $STAGING"
  for rel in anton-bridge node/bin/node c0ntext-engine "ripwire-$TARGET" anton-shell; do
    pkg_check_file "$STAGING" "$rel" || problems=$((problems + 1))
  done
  pkg_check_dir "$STAGING" harness apps/cli/lib/bin.js || problems=$((problems + 1))
  for relmodel in bge-small-en-v1.5/model_quantized.onnx bge-small-en-v1.5/tokenizer.json \
                  ms-marco-MiniLM-L-6-v2/model_quantized.onnx ms-marco-MiniLM-L-6-v2/tokenizer.json; do
    pkg_check_file "$STAGING" "c0ntext-models/$relmodel" || problems=$((problems + 1))
  done
  if [ "$problems" -eq 0 ]; then
    for rel in anton-bridge node/bin/node c0ntext-engine "ripwire-$TARGET" anton-shell; do
      pkg_check_arch "$STAGING/$rel" "$ARCH_EXPECT" "$rel" || problems=$((problems + 1))
    done
  fi
  [ "$problems" -eq 0 ] || pkg_fail "$problems input problem(s); see lines above"
  pkg_log "input staging tree OK"
}

if [ "$VERIFY_ONLY" = 1 ]; then
  pkg_log "== verify-only mode: checking $OUTPUT"
  [ -d "$OUTPUT" ] || pkg_fail "output directory does not exist: $OUTPUT"
  problems=0
  for rel in opt/anton/bin/anton-bridge opt/anton/bin/node opt/anton/bin/c0ntext-engine \
             opt/anton/bin/ripwire opt/anton/bin/anton-shell \
             opt/anton/lib/apps/cli/lib/bin.js \
             opt/anton/share/c0ntext/models/bge-small-en-v1.5/model_quantized.onnx \
             opt/anton/share/c0ntext/models/bge-small-en-v1.5/tokenizer.json \
             opt/anton/share/c0ntext/models/ms-marco-MiniLM-L-6-v2/model_quantized.onnx \
             opt/anton/share/c0ntext/models/ms-marco-MiniLM-L-6-v2/tokenizer.json \
             ANTON-LAUNCHER opt/anton/share/applications/anton.desktop; do
    pkg_check_file "$OUTPUT" "$rel" || problems=$((problems + 1))
  done
  [ "$problems" -eq 0 ] || pkg_fail "$problems output problem(s); see lines above"
  pkg_verify_manifest "$OUTPUT"
  pkg_log "verify-only OK"
  exit 0
fi

check_inputs

ROOT="$OUTPUT/opt/anton"
mkdir -p "$ROOT/bin" "$ROOT/lib" "$ROOT/share/c0ntext/models" "$ROOT/share/applications"

cp "$STAGING/anton-bridge" "$ROOT/bin/anton-bridge"
cp "$STAGING/node/bin/node" "$ROOT/bin/node"
cp "$STAGING/c0ntext-engine" "$ROOT/bin/c0ntext-engine"
cp "$STAGING/ripwire-$TARGET" "$ROOT/bin/ripwire"
cp "$STAGING/anton-shell" "$ROOT/bin/anton-shell"
cp -R "$STAGING/harness/." "$ROOT/lib/"
cp -R "$STAGING/c0ntext-models/." "$ROOT/share/c0ntext/models/"
chmod +x "$ROOT/bin/anton-bridge" "$ROOT/bin/node" "$ROOT/bin/c0ntext-engine" \
         "$ROOT/bin/ripwire" "$ROOT/bin/anton-shell"

cat > "$OUTPUT/ANTON-LAUNCHER" <<'EOF'
#!/bin/sh
# Launch Anton from an extracted Linux distribution.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/opt/anton" && pwd)
export ANTON_ROOT="$ROOT"
export ANTON_DSH_ROOT="$ROOT/lib"
export ANTON_NODE_BINARY="$ROOT/bin/node"
export ANTON_CONTEXT_PLUGIN_ROOT="$ROOT/share/c0ntext/plugin"
export ANTON_BRIDGE_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/anton/bridge.json"
export RIPWIRE_BIN="$ROOT/bin/ripwire"
exec "$ROOT/bin/anton-shell" "$@"
EOF
chmod +x "$OUTPUT/ANTON-LAUNCHER"

cat > "$ROOT/share/applications/anton.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Anton
Comment=Anton coding agent with durable memory
Exec=ANTON-LAUNCHER
Icon=anton
Terminal=false
Categories=Development;IDE;
EOF

pkg_log "== generating manifest"
pkg_generate_manifest "$OUTPUT" "$OUTPUT/MANIFEST.sha256"

pkg_log "== verifying assembled tree"
problems=0
for rel in opt/anton/bin/anton-bridge opt/anton/bin/node opt/anton/bin/c0ntext-engine \
           opt/anton/bin/ripwire opt/anton/bin/anton-shell \
           opt/anton/lib/apps/cli/lib/bin.js \
           opt/anton/share/c0ntext/models/bge-small-en-v1.5/model_quantized.onnx \
           opt/anton/share/c0ntext/models/ms-marco-MiniLM-L-6-v2/model_quantized.onnx \
           ANTON-LAUNCHER opt/anton/share/applications/anton.desktop MANIFEST.sha256; do
  pkg_check_file "$OUTPUT" "$rel" || problems=$((problems + 1))
done
[ "$problems" -eq 0 ] || pkg_fail "$problems output problem(s)"
pkg_verify_manifest "$OUTPUT"
pkg_log "Linux $TARGET package assembled at $OUTPUT"

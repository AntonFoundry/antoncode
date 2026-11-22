#!/bin/sh
# Assemble a Windows Anton installer input tree from already-built artifacts.
# NO network calls, NO compilation: every input is supplied in a staging dir.

set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$DIR/packaging-common.sh"

STAGING=""
OUTPUT=""
TARGET="windows-amd64"
VERIFY_ONLY=0
STRICT_ARCH=0

usage() {
  cat <<EOF
Usage: $0 --staging DIR --output DIR [--target windows-amd64] [options]

Options:
  --staging DIR        directory holding the already-built input artifacts
  --output DIR         directory to write the Program Files style tree into
  --target TARGET      windows-amd64 (default)
  --verify-only        validate an existing --output tree; do not assemble
  --strict-arch        fail if a binary's format cannot be checked
  --help               show this help

Input staging contract (all required, non-empty):
  anton-bridge.exe           compiled bridge binary for Windows
  anton-shell.exe            compiled WebView2 shell
  WebView2Loader.dll         WebView2 loader from the SDK
  node.exe                   Node runtime for Windows
  harness/                   harness lib tree (apps/cli/lib/bin.js)
  c0ntext-engine.exe         cross-compiled c0ntext engine
  c0ntext-models/            bge-small-en-v1.5 and ms-marco-MiniLM-L-6-v2
  ripwire.exe                ripwire binary for Windows

Output layout: <output>/Anton/{Anton.exe,WebView2Loader.dll,node.exe,resources/...}
plus MANIFEST.sha256. This is an installer INPUT tree, not a signed MSI:
building the MSI is a real-machine step documented in packaging.md.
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
case "$TARGET" in windows-amd64) ;; *) pkg_fail "unsupported target: $TARGET" ;; esac
[ -d "$STAGING" ] || pkg_fail "staging directory does not exist: $STAGING"

check_inputs() {
  problems=0
  pkg_log "== checking input staging tree: $STAGING"
  for rel in anton-bridge.exe anton-shell.exe WebView2Loader.dll node.exe \
             c0ntext-engine.exe ripwire.exe; do
    pkg_check_file "$STAGING" "$rel" || problems=$((problems + 1))
  done
  pkg_check_dir "$STAGING" harness apps/cli/lib/bin.js || problems=$((problems + 1))
  for relmodel in bge-small-en-v1.5/model_quantized.onnx bge-small-en-v1.5/tokenizer.json \
                  ms-marco-MiniLM-L-6-v2/model_quantized.onnx ms-marco-MiniLM-L-6-v2/tokenizer.json; do
    pkg_check_file "$STAGING" "c0ntext-models/$relmodel" || problems=$((problems + 1))
  done
  if [ "$problems" -eq 0 ]; then
    for rel in anton-bridge.exe anton-shell.exe WebView2Loader.dll node.exe \
               c0ntext-engine.exe ripwire.exe; do
      pkg_check_arch "$STAGING/$rel" "$TARGET" "$rel" || problems=$((problems + 1))
    done
  fi
  [ "$problems" -eq 0 ] || pkg_fail "$problems input problem(s); see lines above"
  pkg_log "input staging tree OK"
}

FINAL_BINARIES="Anton.exe WebView2Loader.dll node.exe resources/bin/anton-bridge.exe resources/bin/c0ntext-engine.exe resources/bin/ripwire.exe resources/harness/apps/cli/lib/bin.js resources/c0ntext/models/bge-small-en-v1.5/model_quantized.onnx resources/c0ntext/models/bge-small-en-v1.5/tokenizer.json resources/c0ntext/models/ms-marco-MiniLM-L-6-v2/model_quantized.onnx resources/c0ntext/models/ms-marco-MiniLM-L-6-v2/tokenizer.json"

if [ "$VERIFY_ONLY" = 1 ]; then
  pkg_log "== verify-only mode: checking $OUTPUT"
  [ -d "$OUTPUT" ] || pkg_fail "output directory does not exist: $OUTPUT"
  problems=0
  for rel in $FINAL_BINARIES; do
    pkg_check_file "$OUTPUT" "Anton/$rel" || problems=$((problems + 1))
  done
  [ "$problems" -eq 0 ] || pkg_fail "$problems output problem(s); see lines above"
  pkg_verify_manifest "$OUTPUT"
  pkg_log "verify-only OK"
  exit 0
fi

check_inputs

ROOT="$OUTPUT/Anton"
mkdir -p "$ROOT/resources/bin" "$ROOT/resources/harness" "$ROOT/resources/c0ntext/models"

cp "$STAGING/anton-shell.exe" "$ROOT/Anton.exe"
cp "$STAGING/WebView2Loader.dll" "$ROOT/WebView2Loader.dll"
cp "$STAGING/node.exe" "$ROOT/node.exe"
cp "$STAGING/anton-bridge.exe" "$ROOT/resources/bin/anton-bridge.exe"
cp "$STAGING/c0ntext-engine.exe" "$ROOT/resources/bin/c0ntext-engine.exe"
cp "$STAGING/ripwire.exe" "$ROOT/resources/bin/ripwire.exe"
cp -R "$STAGING/harness/." "$ROOT/resources/harness/"
cp -R "$STAGING/c0ntext-models/." "$ROOT/resources/c0ntext/models/"

pkg_log "== generating manifest"
pkg_generate_manifest "$OUTPUT" "$OUTPUT/MANIFEST.sha256"

pkg_log "== verifying assembled tree"
problems=0
for rel in $FINAL_BINARIES; do
  pkg_check_file "$OUTPUT" "Anton/$rel" || problems=$((problems + 1))
done
pkg_check_file "$OUTPUT" "MANIFEST.sha256" || problems=$((problems + 1))
[ "$problems" -eq 0 ] || pkg_fail "$problems output problem(s)"
pkg_verify_manifest "$OUTPUT"
pkg_log "Windows $TARGET installer input assembled at $OUTPUT"

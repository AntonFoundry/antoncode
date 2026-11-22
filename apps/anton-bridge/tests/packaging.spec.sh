#!/bin/sh
# Offline end-to-end test for the Linux and Windows packaging scripts.
# Builds synthetic staging trees from harmless placeholder files, assembles
# packages, verifies them, and checks that tampering is detected.

set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SCRIPTS="$DIR/../scripts"
TMP=$(mktemp -d /tmp/anton-packaging-test.XXXXXX)
trap 'rm -rf "$TMP"' EXIT

pass() { printf 'PASS: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# Create a fake binary with content that `file` will not identify as a real arch.
fake_binary() { printf 'placeholder binary for offline packaging test\n' > "$1"; }

make_common_staging() {
  root=$1
  mkdir -p "$root/node/bin" "$root/harness/apps/cli/lib" \
           "$root/c0ntext-models/bge-small-en-v1.5" "$root/c0ntext-models/ms-marco-MiniLM-L-6-v2"
  fake_binary "$root/node/bin/node"
  printf 'harness-placeholder\n' > "$root/harness/apps/cli/lib/bin.js"
  printf 'model\n' > "$root/c0ntext-models/bge-small-en-v1.5/model_quantized.onnx"
  printf 'tok\n' > "$root/c0ntext-models/bge-small-en-v1.5/tokenizer.json"
  printf 'model\n' > "$root/c0ntext-models/ms-marco-MiniLM-L-6-v2/model_quantized.onnx"
  printf 'tok\n' > "$root/c0ntext-models/ms-marco-MiniLM-L-6-v2/tokenizer.json"
}

echo '== Linux packaging end-to-end'
LSTAGE="$TMP/linux-staging"
LOUT="$TMP/linux-out"
make_common_staging "$LSTAGE"
fake_binary "$LSTAGE/anton-bridge"
fake_binary "$LSTAGE/c0ntext-engine"
fake_binary "$LSTAGE/ripwire-linux-amd64"
fake_binary "$LSTAGE/anton-shell"
sh "$SCRIPTS/build-anton-linux.sh" --staging "$LSTAGE" --output "$LOUT" --target linux-amd64 > "$TMP/linux-build.log" 2>&1 || { cat "$TMP/linux-build.log"; fail 'Linux assembly'; }
pass 'Linux assembly'
[ -x "$LOUT/ANTON-LAUNCHER" ] || fail 'Linux launcher not executable'
[ -f "$LOUT/MANIFEST.sha256" ] || fail 'Linux manifest missing'
sh "$SCRIPTS/build-anton-linux.sh" --staging "$LSTAGE" --output "$LOUT" --target linux-amd64 --verify-only > "$TMP/linux-verify.log" 2>&1 || { cat "$TMP/linux-verify.log"; fail 'Linux verify-only'; }
pass 'Linux verify-only'
printf 'tampered\n' >> "$LOUT/opt/anton/bin/anton-bridge"
if sh "$SCRIPTS/build-anton-linux.sh" --staging "$LSTAGE" --output "$LOUT" --target linux-amd64 --verify-only > "$TMP/linux-tamper.log" 2>&1; then
  fail 'Linux tamper was not detected'
fi
grep -q 'CHANGED' "$TMP/linux-tamper.log" || fail 'Linux tamper reason unclear'
pass 'Linux tamper detection'

echo '== Windows packaging end-to-end'
WSTAGE="$TMP/windows-staging"
WOUT="$TMP/windows-out"
make_common_staging "$WSTAGE"
fake_binary "$WSTAGE/node.exe"
for f in anton-bridge.exe anton-shell.exe WebView2Loader.dll c0ntext-engine.exe ripwire.exe; do fake_binary "$WSTAGE/$f"; done
sh "$SCRIPTS/build-anton-windows.sh" --staging "$WSTAGE" --output "$WOUT" --target windows-amd64 > "$TMP/windows-build.log" 2>&1 || { cat "$TMP/windows-build.log"; fail 'Windows assembly'; }
pass 'Windows assembly'
[ -f "$WOUT/MANIFEST.sha256" ] || fail 'Windows manifest missing'
sh "$SCRIPTS/build-anton-windows.sh" --staging "$WSTAGE" --output "$WOUT" --target windows-amd64 --verify-only > "$TMP/windows-verify.log" 2>&1 || { cat "$TMP/windows-verify.log"; fail 'Windows verify-only'; }
pass 'Windows verify-only'
rm "$WOUT/Anton/WebView2Loader.dll"
if sh "$SCRIPTS/build-anton-windows.sh" --staging "$WSTAGE" --output "$WOUT" --target windows-amd64 --verify-only > "$TMP/windows-tamper.log" 2>&1; then
  fail 'Windows missing file was not detected'
fi
grep -q 'MISSING' "$TMP/windows-tamper.log" || fail 'Windows tamper reason unclear'
pass 'Windows missing-file detection'

echo '== missing input rejected'
EMTY="$TMP/empty-staging"
mkdir -p "$EMTY"
if sh "$SCRIPTS/build-anton-linux.sh" --staging "$EMTY" --output "$TMP/empty-out" > "$TMP/linux-empty.log" 2>&1; then
  fail 'empty staging was accepted'
fi
pass 'empty staging rejected'

printf '\nAll packaging tests passed.\n'

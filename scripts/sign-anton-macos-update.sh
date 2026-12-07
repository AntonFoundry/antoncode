#!/bin/sh
# Sign a release DMG using the key whose public half is embedded in Anton.
set -eu
image=${1:?Usage: scripts/sign-anton-macos-update.sh path/to/Anton-macos-arm64.dmg}
root=$(cd "$(dirname "$0")/.." && pwd)
plist="$root/apps/anton-bridge/macos/Info.plist"
key=${ANTON_UPDATE_SIGNING_KEY:-"$HOME/.anton/release-signing/macos-update-p256.pem"}
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")
public=$(/usr/libexec/PlistBuddy -c 'Print :AntonUpdatePublicKey' "$plist")
test "$(basename "$image")" = Anton-macos-arm64.dmg
actual_public=$(openssl pkey -in "$key" -pubout -outform DER | base64 | tr -d '\n')
if test "$public" != "$actual_public"; then
  printf '%s\n' 'The signing key does not match the public key embedded in Anton.' >&2
  exit 1
fi
size=$(stat -f '%z' "$image")
digest=$(shasum -a 256 "$image" | awk '{print $1}')
signature=$(mktemp "$image.sig.XXXXXX")
trap 'rm -f "$signature"' EXIT
printf 'anton-macos-update-v1\n%s\nAnton-macos-arm64.dmg\n%s\n%s\n' "$version" "$size" "$digest" |
  openssl dgst -sha256 -sign "$key" -out "$signature"
mv "$signature" "$image.sig"

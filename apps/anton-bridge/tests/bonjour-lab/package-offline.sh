#!/bin/bash
# Build and sign only. Never execute the resulting app, fixture or helper.
set -eu
umask 077
lab=$(cd "$(dirname "$0")" && pwd -P)
output=$(mktemp -d /tmp/anton-bonjour-lab-bundle.XXXXXX)
app="$output/Anton Bonjour Lab.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/bin"
cp "$lab/Info.plist" "$contents/Info.plist"
/usr/bin/plutil -lint "$contents/Info.plist"
/usr/bin/swiftc -parse-as-library -target "$(uname -m)-apple-macosx13.0" "$lab/Launcher.swift" -o "$contents/MacOS/BonjourLab"
# No dependency installation. Require an existing Bun executable.
bun build --compile "$lab/fixture.ts" --outfile "$contents/Resources/bin/bonjour-lab-fixture"
/usr/bin/clang -Wall -Wextra -Werror -mmacosx-version-min=13.0 "$lab/../../macos/bonjour-publisher.c" -o "$contents/Resources/bin/anton-bonjour-publisher"
/usr/bin/clang -Wall -Wextra -Werror -mmacosx-version-min=13.0 "$lab/../../macos/bonjour-browser.c" -o "$contents/Resources/bin/anton-bonjour-browser"
/usr/bin/codesign --force --sign - -i dev.antoncode.anton.bonjour-lab.browser "$contents/Resources/bin/anton-bonjour-browser"
/usr/bin/codesign --force --sign - -i dev.antoncode.anton.bonjour-lab.publisher "$contents/Resources/bin/anton-bonjour-publisher"
/usr/bin/codesign --force --sign - -i dev.antoncode.anton.bonjour-lab.fixture "$contents/Resources/bin/bonjour-lab-fixture"
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --deep --strict "$app"
printf '%s\n' "$app"

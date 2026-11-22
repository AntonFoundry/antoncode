#!/bin/sh
# Shared helpers for the offline Linux/Windows Anton packaging scripts.
# This file is sourced, never executed on its own.

PKG_STRICT_ARCH=0

pkg_log() { printf '%s\n' "$*"; }
pkg_fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# pkg_check_file ROOT REL -- verify a required regular file exists and is non-empty.
pkg_check_file() {
  root=$1
  rel=$2
  path="$root/$rel"
  if [ ! -e "$path" ]; then printf 'MISSING file: %s\n' "$rel"; return 1; fi
  if [ ! -f "$path" ]; then printf 'NOT A FILE: %s\n' "$rel"; return 1; fi
  if [ ! -s "$path" ]; then printf 'EMPTY file: %s\n' "$rel"; return 1; fi
  return 0
}

# pkg_check_dir ROOT REL [REQUIRED_CHILD ...] -- verify a directory and its key contents.
pkg_check_dir() {
  root=$1
  rel=$2
  shift 2
  path="$root/$rel"
  if [ ! -e "$path" ]; then printf 'MISSING dir: %s\n' "$rel"; return 1; fi
  if [ ! -d "$path" ]; then printf 'NOT A DIRECTORY: %s\n' "$rel"; return 1; fi
  for child in "$@"; do
    if [ ! -s "$path/$child" ]; then printf 'MISSING/EMPTY in %s: %s\n' "$rel" "$child"; return 1; fi
  done
  return 0
}

# pkg_check_arch PATH EXPECTED REL -- assert format when `file` can identify a binary.
# Placeholder text files are reported as not checkable: in normal mode that is a
# warning (so offline placeholder tests work); --strict-arch makes it an error.
pkg_check_arch() {
  path=$1
  expected=$2
  rel=$3
  command -v file >/dev/null 2>&1 || return 0
  desc=$(file -b "$path" 2>/dev/null || true)
  case "$desc" in
    *ELF*|*PE32*|*Mach-O*|*executable*|*shared\ object*)
      case "$expected" in
        linux-amd64)  printf '%s' "$desc" | grep -Eq 'ELF.*(x86-64|x86_64)' || { printf 'WRONG ARCH %s: %s\n' "$rel" "$desc"; return 1; } ;;
        linux-arm64)  printf '%s' "$desc" | grep -Eq 'ELF.*(aarch64|ARM aarch64)' || { printf 'WRONG ARCH %s: %s\n' "$rel" "$desc"; return 1; } ;;
        windows-amd64) printf '%s' "$desc" | grep -Eq 'PE32\+' || { printf 'WRONG ARCH %s: %s\n' "$rel" "$desc"; return 1; } ;;
        *) pkg_fail "unknown target for arch check: $expected" ;;
      esac
      ;;
    *)
      printf 'WARN arch not checkable %s: %s\n' "$rel" "$desc"
      [ "$PKG_STRICT_ARCH" = 1 ] && return 1
      ;;
  esac
  return 0
}

# pkg_generate_manifest ROOT OUTPUT -- deterministic sha256 manifest of all files.
pkg_generate_manifest() {
  root=$1
  output=$2
  python3 - "$root" > "$output" <<'PY'
import hashlib, os, sys
root = os.path.abspath(sys.argv[1])
rows = []
for base, dirs, files in os.walk(root):
    dirs.sort()
    files.sort()
    for name in files:
        path = os.path.join(base, name)
        rel = os.path.relpath(path, root).replace(os.sep, '/')
        if rel == 'MANIFEST.sha256':
            continue
        h = hashlib.sha256()
        with open(path, 'rb') as stream:
            for chunk in iter(lambda: stream.read(1 << 20), b''):
                h.update(chunk)
        rows.append((rel, h.hexdigest()))
for rel, digest in sorted(rows):
    print(f'{digest}  {rel}')
PY
}

# pkg_verify_manifest ROOT -- check every manifest line against the files on disk.
pkg_verify_manifest() {
  root=$1
  python3 - "$root" <<'PY'
import hashlib, os, sys
root = os.path.abspath(sys.argv[1])
manifest = os.path.join(root, 'MANIFEST.sha256')
if not os.path.isfile(manifest):
    print(f'MISSING manifest: {manifest}', file=sys.stderr)
    sys.exit(1)
expected = {}
with open(manifest, 'r', encoding='utf-8') as stream:
    for line in stream:
        line = line.rstrip('\n')
        if not line:
            continue
        digest, rel = line.split('  ', 1)
        expected[rel] = digest
actual = {}
for base, dirs, files in os.walk(root):
    dirs.sort()
    files.sort()
    for name in files:
        path = os.path.join(base, name)
        rel = os.path.relpath(path, root).replace(os.sep, '/')
        if rel == 'MANIFEST.sha256':
            continue
        h = hashlib.sha256()
        with open(path, 'rb') as stream:
            for chunk in iter(lambda: stream.read(1 << 20), b''):
                h.update(chunk)
        actual[rel] = h.hexdigest()
problems = []
for rel in sorted(set(expected) | set(actual)):
    if rel not in actual:
        problems.append(f'MISSING: {rel}')
    elif rel not in expected:
        problems.append(f'EXTRA: {rel}')
    elif expected[rel] != actual[rel]:
        problems.append(f'CHANGED: {rel}')
if problems:
    for problem in problems:
        print(problem, file=sys.stderr)
    sys.exit(1)
print(f'manifest OK: {len(actual)} files')
PY
}

# pkg_usage HELP_TEXT -- print help when --help is used.
pkg_usage() {
  printf '%s\n' "$1"
}

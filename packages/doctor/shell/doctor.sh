#!/bin/sh
set -eu

BASE="${CHERRY_DOCTOR_BASE_URL:-https://cdn.cherry-ai.com/doctor}"

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
  Darwin) target="darwin" ;;
  Linux) target="linux" ;;
  *) echo "Unsupported operating system: $os" >&2; exit 1 ;;
esac
case "$arch" in
  arm64|aarch64) cpu="arm64" ;;
  x86_64|amd64) cpu="x64" ;;
  *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
esac

asset="cherry-doctor-${target}-${cpu}.tar.gz"
work="$(mktemp -d "${TMPDIR:-/tmp}/cherry-doctor.XXXXXX")"
trap 'rm -rf "$work"' EXIT HUP INT TERM

curl -fsSL "$BASE/manifest.json" -o "$work/manifest.json"
expected="$(sed -n 's/.*"'"$asset"'"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{64\}\)".*/\1/p' "$work/manifest.json")"
if [ -z "$expected" ]; then
  echo "The doctor manifest does not list $asset" >&2
  exit 1
fi

curl -fsSL "$BASE/$asset" -o "$work/$asset"
if command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "$work/$asset" | awk '{print $1}')"
else
  actual="$(sha256sum "$work/$asset" | awk '{print $1}')"
fi
if [ "$actual" != "$expected" ]; then
  echo "Checksum mismatch for $asset" >&2
  exit 1
fi

tar -xzf "$work/$asset" -C "$work"
# A piped invocation (curl ... | sh) consumes stdin; reattach the terminal for prompts.
if [ -r /dev/tty ]; then
  exec "$work/bun" "$work/doctor.mjs" "$@" < /dev/tty
fi
exec "$work/bun" "$work/doctor.mjs" "$@"

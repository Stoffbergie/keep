#!/bin/sh
set -eu

main() {
  directory="${KEEP_INSTALL_DIR:-$HOME/.local/bin}"
  case "$(uname -s) $(uname -m)" in
    "Linux x86_64") target=x86_64-unknown-linux-musl ;;
    "Linux aarch64" | "Linux arm64") target=aarch64-unknown-linux-gnu ;;
    "Darwin x86_64") target=x86_64-apple-darwin ;;
    "Darwin arm64") target=aarch64-apple-darwin ;;
    *) fail "there is no download for $(uname -s) $(uname -m); see https://github.com/Stoffbergie/keep/releases" ;;
  esac
  archive="keep-$target.tar.gz"
  latest=$(curl -fsSL -o /dev/null -w '%{url_effective}' https://github.com/Stoffbergie/keep/releases/latest)
  release="https://github.com/Stoffbergie/keep/releases/download/${latest##*/}"

  mkdir -p "$directory"
  directory=$(cd "$directory" && pwd)
  work=$(mktemp -d "$directory/.keep-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM
  curl -fsSL -o "$work/$archive" "$release/$archive"
  curl -fsSL -o "$work/SHA256SUMS" "$release/SHA256SUMS"
  expected=$(awk -v name="./$archive" '$2 == name { print $1 }' "$work/SHA256SUMS")
  if [ -z "$expected" ] || [ "$(checksum "$work/$archive")" != "$expected" ]; then
    fail "the checksum of $archive does not match its release"
  fi

  tar -xzf "$work/$archive" -C "$work"
  version=$("$work/keep" --version) || fail "the download does not run on this system; on ARM64 Linux it needs glibc 2.39 or newer"
  mv "$work/keep" "$directory/keep"
  echo "Installed $version to $directory/keep"
  case ":$PATH:" in
    *":$directory:"*) ;;
    *) echo "Add it to your PATH: export PATH=\"$directory:\$PATH\"" ;;
  esac
}

checksum() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

fail() {
  echo "keep: $1" >&2
  exit 1
}

main

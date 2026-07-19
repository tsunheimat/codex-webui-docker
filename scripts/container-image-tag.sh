#!/bin/sh

set -eu

LC_ALL=C
export LC_ALL

fail() {
  printf 'container-image-tag: %s\n' "$1" >&2
  exit 1
}

if [ "$#" -ne 2 ]; then
  fail "usage: $0 <Dockerfile> <40-hex Git commit SHA>"
fi

dockerfile=$1
git_sha=$2

[ -f "$dockerfile" ] && [ -r "$dockerfile" ] || fail "Dockerfile is not a readable file: $dockerfile"

declaration_result=$(
  awk '
    {
      line = $0
      sub(/^[[:space:]]*/, "", line)
      if (line == "" || substr(line, 1, 1) == "#") {
        next
      }

      instruction = line
      sub(/[[:space:]].*$/, "", instruction)
      if (tolower(instruction) != "arg") {
        next
      }

      sub(/^[^[:space:]]+[[:space:]]+/, "", line)
      if (line ~ /^CODEX_VERSION([=[:space:]]|$)/) {
        count++
        declaration = line
      }
    }
    END {
      print count + 0
      print declaration
    }
  ' "$dockerfile"
)

declaration_count=$(printf '%s\n' "$declaration_result" | sed -n '1p')
declaration=$(printf '%s\n' "$declaration_result" | sed -n '2p')

if [ "$declaration_count" -ne 1 ]; then
  fail "expected exactly one active ARG CODEX_VERSION declaration, found $declaration_count"
fi

version_pattern='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
if printf '%s\n' "$declaration" | grep -Eq "^CODEX_VERSION=${version_pattern}[[:space:]]*$"; then
  codex_version=${declaration#CODEX_VERSION=}
  codex_version=$(printf '%s\n' "$codex_version" | sed 's/[[:space:]]*$//')
else
  fail "ARG CODEX_VERSION must have one stable MAJOR.MINOR.PATCH default"
fi

if ! printf '%s\n' "$git_sha" | grep -Eq '^[0-9a-fA-F]{40}$'; then
  fail "Git commit SHA must contain exactly 40 hexadecimal characters"
fi

short_sha=$(printf '%s\n' "$git_sha" | cut -c 1-12 | tr '[:upper:]' '[:lower:]')
image_tag="${codex_version}-${short_sha}"

if [ "${#image_tag}" -gt 128 ]; then
  fail "derived image tag exceeds the registry's 128-character limit"
fi

printf '%s\n' "$image_tag"

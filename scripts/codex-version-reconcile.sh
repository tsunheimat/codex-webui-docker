#!/bin/sh

set -eu

LC_ALL=C
export LC_ALL

fail() {
  printf 'codex-version-reconcile: %s\n' "$1" >&2
  exit 1
}

if [ "$#" -ne 2 ]; then
  fail "usage: $0 <Dockerfile> <npm-view-JSON>"
fi

dockerfile=$1
npm_view_json=$2

[ -f "$dockerfile" ] && [ -r "$dockerfile" ] && [ -w "$dockerfile" ] || \
  fail "Dockerfile is not a readable and writable file: $dockerfile"
[ -f "$npm_view_json" ] && [ -r "$npm_view_json" ] || \
  fail "npm view response is not a readable file: $npm_view_json"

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
  current_version=${declaration#CODEX_VERSION=}
  current_version=$(printf '%s\n' "$current_version" | sed 's/[[:space:]]*$//')
else
  fail "ARG CODEX_VERSION must have one stable MAJOR.MINOR.PATCH default"
fi

if ! latest_version=$(jq -er 'if type == "string" and length > 0 then . else error("expected a non-empty JSON string") end' "$npm_view_json"); then
  fail "npm dist-tags.latest response must be exactly one non-empty JSON string"
fi

if ! printf '%s\n' "$latest_version" | grep -Eq "^${version_pattern}$"; then
  fail "npm dist-tags.latest must be one stable MAJOR.MINOR.PATCH version"
fi

compare_component() {
  left=$1
  right=$2

  if [ "${#left}" -lt "${#right}" ]; then
    printf '%s\n' -1
  elif [ "${#left}" -gt "${#right}" ]; then
    printf '%s\n' 1
  elif [ "$left" = "$right" ]; then
    printf '%s\n' 0
  elif [ "$(printf '%s\n%s\n' "$left" "$right" | sort | sed -n '1p')" = "$left" ]; then
    printf '%s\n' -1
  else
    printf '%s\n' 1
  fi
}

old_ifs=$IFS
IFS=.
set -- $current_version
current_major=$1
current_minor=$2
current_patch=$3
set -- $latest_version
latest_major=$1
latest_minor=$2
latest_patch=$3
IFS=$old_ifs

comparison=0
for components in \
  "$current_major $latest_major" \
  "$current_minor $latest_minor" \
  "$current_patch $latest_patch"
do
  set -- $components
  comparison=$(compare_component "$1" "$2")
  [ "$comparison" -eq 0 ] || break
done

if [ "$comparison" -gt 0 ]; then
  fail "refusing downgrade from ${current_version} to ${latest_version}"
fi

update=false
if [ "$comparison" -lt 0 ]; then
  temporary_file=$(mktemp "${dockerfile}.tmp.XXXXXX") || fail "could not create a temporary Dockerfile"
  trap 'rm -f -- "$temporary_file"' EXIT HUP INT TERM

  if ! awk -v current="$current_version" -v latest="$latest_version" '
    {
      original = $0
      line = original
      sub(/^[[:space:]]*/, "", line)
      instruction = line
      sub(/[[:space:]].*$/, "", instruction)
      if (tolower(instruction) == "arg") {
        sub(/^[^[:space:]]+[[:space:]]+/, "", line)
        if (line ~ ("^CODEX_VERSION=" current "[[:space:]]*$")) {
          sub("CODEX_VERSION=" current, "CODEX_VERSION=" latest, original)
        }
      }
      print original
    }
  ' "$dockerfile" > "$temporary_file"; then
    fail "could not render the updated Dockerfile"
  fi

  chmod --reference="$dockerfile" "$temporary_file" || fail "could not preserve Dockerfile permissions"
  mv -- "$temporary_file" "$dockerfile" || fail "could not replace the Dockerfile"
  trap - EXIT HUP INT TERM
  update=true
fi

printf 'current=%s\n' "$current_version"
printf 'latest=%s\n' "$latest_version"
printf 'update=%s\n' "$update"

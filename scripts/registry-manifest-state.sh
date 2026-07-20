#!/bin/sh

set -eu

LC_ALL=C
export LC_ALL

fail() {
  printf 'registry-manifest-state: %s\n' "$1" >&2
  exit 1
}

if [ "$#" -ne 3 ]; then
  fail "usage: $0 <GHCR repository> <immutable tag> <publish-latest:true|false>"
fi

image_name=$1
immutable_tag=$2
publish_latest=$3
curl_bin=${CURL_BIN:-curl}

case "$image_name" in
  ''|/*|*/|*//*) fail "GHCR repository name is invalid" ;;
esac
printf '%s\n' "$image_name" | grep -Eq '^[a-z0-9._/-]+$' || fail "GHCR repository name is invalid"
printf '%s\n' "$immutable_tag" | grep -Eq '^[A-Za-z0-9._-]+$' || fail "immutable image tag is invalid"
case "$publish_latest" in
  true|false) ;;
  *) fail "publish-latest must be true or false" ;;
esac

[ -n "${GHCR_PASSWORD:-}" ] && [ -n "${GITHUB_ACTOR:-}" ] || \
  fail "required short-lived GitHub authentication is unavailable"
[ -x "$curl_bin" ] || command -v "$curl_bin" >/dev/null 2>&1 || fail "curl executable is unavailable"

work_directory=$(mktemp -d) || fail "could not create temporary registry probe directory"
trap 'rm -rf -- "$work_directory"' EXIT HUP INT TERM
token_response=$work_directory/token.json

if ! token_status=$(
  "$curl_bin" --silent --show-error \
    --connect-timeout 15 \
    --max-time 30 \
    --output "$token_response" \
    --write-out '%{http_code}' \
    --user "${GITHUB_ACTOR}:${GHCR_PASSWORD}" \
    --get \
    --data-urlencode 'service=ghcr.io' \
    --data-urlencode "scope=repository:${image_name}:pull" \
    https://ghcr.io/token
); then
  fail "registry token request encountered a network or protocol error"
fi

if [ "$token_status" != 200 ]; then
  fail "registry token request returned unexpected HTTP status ${token_status}"
fi

if ! registry_token=$(jq -er '(.token // .access_token) | strings | select(length > 0)' "$token_response"); then
  fail "registry token response did not contain a usable bearer token"
fi
if ! printf '%s\n' "$registry_token" | grep -Eq '^[-A-Za-z0-9._~+/]+=*$'; then
  fail "registry token response contained an invalid bearer token"
fi
printf '::add-mask::%s\n' "$registry_token" >&2

probe_manifest() {
  probe_tag=$1
  header_file=$2

  if ! probe_status=$(
    "$curl_bin" --silent --show-error \
      --connect-timeout 15 \
      --max-time 30 \
      --output /dev/null \
      --dump-header "$header_file" \
      --write-out '%{http_code}' \
      --head \
      --header "Authorization: Bearer ${registry_token}" \
      --header 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
      "https://ghcr.io/v2/${image_name}/manifests/${probe_tag}"
  ); then
    fail "manifest probe for ${probe_tag} encountered a network or protocol error"
  fi

  printf '%s\n' "$probe_status"
}

manifest_digest() {
  header_file=$1
  digest_result=$(
    awk '
      tolower($1) == "docker-content-digest:" {
        gsub(/\r/, "", $2)
        count++
        digest = $2
      }
      END {
        print count + 0
        print digest
      }
    ' "$header_file"
  )
  digest_count=$(printf '%s\n' "$digest_result" | sed -n '1p')
  digest=$(printf '%s\n' "$digest_result" | sed -n '2p')
  [ "$digest_count" -eq 1 ] || fail "manifest response did not contain exactly one digest"
  printf '%s\n' "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$' || \
    fail "manifest response contained an invalid digest"
  printf '%s\n' "$digest"
}

immutable_headers=$work_directory/immutable.headers
immutable_status=$(probe_manifest "$immutable_tag" "$immutable_headers")

case "$immutable_status" in
  200)
    immutable_exists=true
    push=false
    immutable_digest=$(manifest_digest "$immutable_headers")
    ;;
  404)
    immutable_exists=false
    push=true
    immutable_digest=
    ;;
  *)
    fail "immutable manifest probe returned unexpected HTTP status ${immutable_status}"
    ;;
esac

update_latest=false
latest_current=not-requested
if [ "$publish_latest" = true ]; then
  if [ "$immutable_exists" = false ]; then
    update_latest=true
    latest_current=false
  else
    latest_headers=$work_directory/latest.headers
    latest_status=$(probe_manifest latest "$latest_headers")
    case "$latest_status" in
      200)
        latest_digest=$(manifest_digest "$latest_headers")
        if [ "$latest_digest" = "$immutable_digest" ]; then
          latest_current=true
        else
          latest_current=false
          update_latest=true
        fi
        ;;
      404)
        latest_current=false
        update_latest=true
        ;;
      *)
        fail "latest manifest probe returned unexpected HTTP status ${latest_status}"
        ;;
    esac
  fi
fi

printf 'immutable_exists=%s\n' "$immutable_exists"
printf 'push=%s\n' "$push"
printf 'latest_current=%s\n' "$latest_current"
printf 'update_latest=%s\n' "$update_latest"

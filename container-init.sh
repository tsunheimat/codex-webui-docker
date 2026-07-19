#!/bin/sh
set -eu

: "${CODEX_HOME:=/codex-home}"
: "${CODEX_USER_HOME:=${CODEX_HOME}/home}"
: "${CODEX_CONFIG_SOURCE:=/bootstrap-config/config.toml}"
: "${CODEX_AUTH_SOURCE:=/bootstrap-auth/auth.json}"

case "${CODEX_HOME}" in
  ""|/)
    echo "CODEX_HOME must be a dedicated directory" >&2
    exit 1
    ;;
esac

case "${CODEX_USER_HOME}" in
  "${CODEX_HOME}"/*) ;;
  *)
    echo "CODEX_USER_HOME must be inside CODEX_HOME" >&2
    exit 1
    ;;
esac

test -s "${CODEX_CONFIG_SOURCE}"
test -s "${CODEX_AUTH_SOURCE}"
mkdir -p "${CODEX_HOME}"
test ! -L "${CODEX_USER_HOME}"
mkdir -p "${CODEX_USER_HOME}"
chmod 0700 "${CODEX_USER_HOME}"
test ! -d "${CODEX_HOME}/config.toml"
test ! -d "${CODEX_HOME}/auth.json"

umask 077
config_tmp="$(mktemp "${CODEX_HOME}/.config.toml.XXXXXX")"
auth_tmp="$(mktemp "${CODEX_HOME}/.auth.json.XXXXXX")"

cleanup() {
  if [ -n "${config_tmp:-}" ]; then rm -f "${config_tmp}"; fi
  if [ -n "${auth_tmp:-}" ]; then rm -f "${auth_tmp}"; fi
}
trap cleanup EXIT HUP INT TERM

cp "${CODEX_CONFIG_SOURCE}" "${config_tmp}"
cp "${CODEX_AUTH_SOURCE}" "${auth_tmp}"
chmod 0600 "${config_tmp}" "${auth_tmp}"
mv -f "${config_tmp}" "${CODEX_HOME}/config.toml"
config_tmp=""
mv -f "${auth_tmp}" "${CODEX_HOME}/auth.json"
auth_tmp=""

trap - EXIT HUP INT TERM

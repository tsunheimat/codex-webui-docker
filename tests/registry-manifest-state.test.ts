import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const helper = join(root, "scripts", "registry-manifest-state.sh");
const digestA = `sha256:${"a".repeat(64)}`;
const digestB = `sha256:${"b".repeat(64)}`;

let fixture = "";
let fakeCurl = "";
let callLog = "";

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "registry-manifest-state-"));
  fakeCurl = join(fixture, "curl");
  callLog = join(fixture, "calls.log");
  writeFileSync(fakeCurl, `#!/bin/sh
set -eu
output=/dev/null
headers=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift 2 ;;
    --dump-header) headers=$2; shift 2 ;;
    --write-out|--user|--data-urlencode|--header|--connect-timeout|--max-time) shift 2 ;;
    --silent|--show-error|--get|--head) shift ;;
    https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$FIXTURE_LOG"
if [ "\${FIXTURE_FAIL_URL:-}" = "$url" ]; then
  exit 7
fi
if [ "$url" = 'https://ghcr.io/token' ]; then
  printf '%s\\n' "$FIXTURE_TOKEN_JSON" > "$output"
  printf '%s' "\${FIXTURE_TOKEN_STATUS:-200}"
  exit 0
fi
tag=\${url##*/}
case "$tag" in
  latest)
    status=\${FIXTURE_LATEST_STATUS:-404}
    digest=\${FIXTURE_LATEST_DIGEST:-}
    ;;
  *)
    status=\${FIXTURE_IMMUTABLE_STATUS:-404}
    digest=\${FIXTURE_IMMUTABLE_DIGEST:-}
    ;;
esac
if [ -n "$headers" ]; then
  : > "$headers"
  if [ "$status" = 200 ] && [ -n "$digest" ]; then
    printf 'Docker-Content-Digest: %s\\r\\n' "$digest" > "$headers"
  fi
fi
printf '%s' "$status"
`);
  chmodSync(fakeCurl, 0o755);
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

function probe(publishLatest: boolean, overrides: Record<string, string> = {}) {
  const result = Bun.spawnSync([
    helper,
    "tsunheimat/codex-webui-docker",
    "0.144.6-abcdef012345",
    String(publishLatest),
  ], {
    cwd: root,
    env: {
      ...process.env,
      CURL_BIN: fakeCurl,
      FIXTURE_LOG: callLog,
      FIXTURE_TOKEN_JSON: '{"token":"fixture-token"}',
      GHCR_PASSWORD: "test-password",
      GITHUB_ACTOR: "test-actor",
      ...overrides,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
    calls: existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [],
  };
}

describe("GHCR manifest reconciliation", () => {
  test("is an executable POSIX shell helper", () => {
    const source = readFileSync(helper, "utf8");
    const syntax = Bun.spawnSync(["/bin/sh", "-n", helper], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(statSync(helper).mode & 0o111).not.toBe(0);
    expect(syntax.exitCode, new TextDecoder().decode(syntax.stderr)).toBe(0);
    expect(source).toContain("printf '::add-mask::%s\\n' \"$registry_token\"");
    expect(source).toContain('--header "Authorization: Bearer ${registry_token}"');
    expect(source).not.toContain("Authorization: Bearer ***");
    expect(source).not.toContain('cat "$token_response"');
  });

  test("reports a complete immutable and latest state as a no-op", () => {
    const result = probe(true, {
      FIXTURE_IMMUTABLE_STATUS: "200",
      FIXTURE_IMMUTABLE_DIGEST: digestA,
      FIXTURE_LATEST_STATUS: "200",
      FIXTURE_LATEST_DIGEST: digestA,
    });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "immutable_exists=true\npush=false\nlatest_current=true\nupdate_latest=false\n",
    );
    expect(result.calls).toHaveLength(3);
  });

  test("requests one build for a missing immutable and defers latest to that build", () => {
    const result = probe(true, { FIXTURE_IMMUTABLE_STATUS: "404" });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "immutable_exists=false\npush=true\nlatest_current=false\nupdate_latest=true\n",
    );
    expect(result.calls).toHaveLength(2);
    expect(result.calls.some((call) => call.endsWith("/manifests/latest"))).toBe(false);
  });

  test("repairs missing or stale latest without rebuilding an existing immutable", () => {
    for (const latest of [
      { FIXTURE_LATEST_STATUS: "404" },
      { FIXTURE_LATEST_STATUS: "200", FIXTURE_LATEST_DIGEST: digestB },
    ]) {
      const result = probe(true, {
        FIXTURE_IMMUTABLE_STATUS: "200",
        FIXTURE_IMMUTABLE_DIGEST: digestA,
        ...latest,
      });

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("push=false\n");
      expect(result.stdout).toContain("latest_current=false\nupdate_latest=true\n");
    }
  });

  test("never probes or updates latest for branch publication", () => {
    const result = probe(false, {
      FIXTURE_IMMUTABLE_STATUS: "200",
      FIXTURE_IMMUTABLE_DIGEST: digestA,
    });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("push=false\nlatest_current=not-requested\nupdate_latest=false\n");
    expect(result.calls).toHaveLength(2);
  });

  test("fails closed on network, unexpected status, malformed token, and missing digest", () => {
    for (const overrides of [
      { FIXTURE_FAIL_URL: "https://ghcr.io/token" },
      { FIXTURE_TOKEN_STATUS: "503" },
      { FIXTURE_TOKEN_JSON: "{}" },
      { FIXTURE_IMMUTABLE_STATUS: "500" },
      { FIXTURE_IMMUTABLE_STATUS: "200" },
      {
        FIXTURE_IMMUTABLE_STATUS: "200",
        FIXTURE_IMMUTABLE_DIGEST: digestA,
        FIXTURE_LATEST_STATUS: "200",
      },
    ]) {
      const result = probe(true, overrides);
      expect(result.exitCode, JSON.stringify(overrides)).not.toBe(0);
    }
  });
});

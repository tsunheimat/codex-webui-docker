import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const helper = join(root, "scripts", "codex-version-reconcile.sh");

function runReconcile(dockerfile: string, npmResponse: string) {
  const fixture = mkdtempSync(join(tmpdir(), "codex-version-reconcile-"));
  const dockerfilePath = join(fixture, "Dockerfile");
  const responsePath = join(fixture, "npm-view.json");
  writeFileSync(dockerfilePath, dockerfile);
  writeFileSync(responsePath, npmResponse);

  try {
    const result = Bun.spawnSync([helper, dockerfilePath, responsePath], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      dockerfile: readFileSync(dockerfilePath, "utf8"),
    };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe("automatic Codex version reconciliation", () => {
  test("is an executable POSIX shell helper", () => {
    const syntax = Bun.spawnSync(["/bin/sh", "-n", helper], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(statSync(helper).mode & 0o111).not.toBe(0);
    expect(syntax.exitCode, new TextDecoder().decode(syntax.stderr)).toBe(0);
  });

  test("leaves an equal stable version byte-for-byte unchanged", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    const currentVersion = dockerfile.match(/^ARG CODEX_VERSION=(\d+\.\d+\.\d+)$/m)?.[1];
    expect(currentVersion).toBeDefined();
    const result = runReconcile(dockerfile, `${JSON.stringify(currentVersion)}\n`);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`current=${currentVersion}\nlatest=${currentVersion}\nupdate=false\n`);
    expect(result.dockerfile).toBe(dockerfile);
  });

  test("updates only the single active ARG for newer patch, minor, and major versions", () => {
    for (const [current, latest] of [
      ["0.144.6", "0.144.7"],
      ["0.144.99", "0.145.0"],
      ["9.999.999", "10.0.0"],
      ["1.999999999999999999999999.9", "1.1000000000000000000000000.0"],
    ]) {
      const dockerfile = `# ARG CODEX_VERSION=${current}\n  ARG CODEX_VERSION=${current}  \nRUN echo ${current}\n`;
      const result = runReconcile(dockerfile, `${JSON.stringify(latest)}\n`);

      expect(result.exitCode, `${current} -> ${latest}: ${result.stderr}`).toBe(0);
      expect(result.stdout).toBe(`current=${current}\nlatest=${latest}\nupdate=true\n`);
      expect(result.dockerfile).toBe(
        `# ARG CODEX_VERSION=${current}\n  ARG CODEX_VERSION=${latest}  \nRUN echo ${current}\n`,
      );
    }
  });

  test("fails closed on downgrades without editing the Dockerfile", () => {
    for (const [current, latest] of [
      ["1.0.0", "0.999.999"],
      ["1.10.0", "1.9.999"],
      ["1.10.20", "1.10.19"],
    ]) {
      const dockerfile = `ARG CODEX_VERSION=${current}\nFROM scratch\n`;
      const result = runReconcile(dockerfile, JSON.stringify(latest));

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`refusing downgrade from ${current} to ${latest}`);
      expect(result.dockerfile).toBe(dockerfile);
    }
  });

  test("rejects malformed, prerelease, build, and non-string npm responses", () => {
    for (const response of [
      "",
      "not-json",
      "null",
      "{}",
      "[]",
      '"0.145"',
      '"0.145.0-rc.1"',
      '"0.145.0+build.1"',
      '"00.145.0"',
      '" 0.145.0"',
    ]) {
      const dockerfile = "ARG CODEX_VERSION=0.144.6\nFROM scratch\n";
      const result = runReconcile(dockerfile, response);

      expect(result.exitCode, response).not.toBe(0);
      expect(result.dockerfile).toBe(dockerfile);
    }
  });

  test("rejects ambiguous or malformed local Dockerfile versions", () => {
    for (const dockerfile of [
      "FROM scratch\n",
      "ARG CODEX_VERSION=0.144.6\nARG CODEX_VERSION=0.144.7\n",
      "ARG CODEX_VERSION=0.144\n",
      "ARG CODEX_VERSION=0.144.6-rc.1\n",
      "ARG CODEX_VERSION=01.144.6\n",
    ]) {
      const result = runReconcile(dockerfile, '"0.145.0"');

      expect(result.exitCode).not.toBe(0);
      expect(result.dockerfile).toBe(dockerfile);
    }
  });
});

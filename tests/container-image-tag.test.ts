import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const helper = join(root, "scripts", "container-image-tag.sh");
const validSha = "ABCDEF0123456789abcdef0123456789abcdef01";

function runHelper(dockerfile: string, sha = validSha) {
  const fixture = mkdtempSync(join(tmpdir(), "codex-webui-image-tag-"));
  const dockerfilePath = join(fixture, "Dockerfile");
  writeFileSync(dockerfilePath, dockerfile);

  try {
    const result = Bun.spawnSync([helper, dockerfilePath, sha], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe("container image tag contract", () => {
  test("is executable POSIX sh without Bash 4-only syntax", () => {
    const source = readFileSync(helper, "utf8");
    const syntax = Bun.spawnSync(["/bin/sh", "-n", helper], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(source.startsWith("#!/bin/sh\n")).toBe(true);
    expect(source).not.toContain("mapfile");
    expect(source).not.toContain("< <(");
    expect(source).not.toMatch(/\$\{[^}]+,,\}/);
    expect(statSync(helper).mode & 0o111).not.toBe(0);
    expect(syntax.exitCode, new TextDecoder().decode(syntax.stderr)).toBe(0);
  });

  test("derives the sole tag from the real Dockerfile and a full Git SHA", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    const currentVersion = dockerfile.match(/^ARG CODEX_VERSION=(\d+\.\d+\.\d+)$/m)?.[1];
    const result = runHelper(dockerfile);

    expect(currentVersion).toBeDefined();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${currentVersion}-abcdef012345\n`);
    expect(result.stderr).toBe("");
  });

  test("rejects missing and duplicate CODEX_VERSION declarations", () => {
    const missing = runHelper("FROM scratch\n# ARG CODEX_VERSION=0.144.6\n");
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("expected exactly one active ARG CODEX_VERSION declaration, found 0");

    const duplicate = runHelper([
      "ARG CODEX_VERSION=0.144.6",
      "FROM scratch",
      "arg CODEX_VERSION=0.144.7",
      "",
    ].join("\n"));
    expect(duplicate.exitCode).not.toBe(0);
    expect(duplicate.stderr).toContain("expected exactly one active ARG CODEX_VERSION declaration, found 2");
  });

  test("rejects missing or malformed stable version defaults", () => {
    for (const declaration of [
      "ARG CODEX_VERSION",
      "ARG CODEX_VERSION=0.144",
      "ARG CODEX_VERSION=01.144.6",
      "ARG CODEX_VERSION=0.144.6-rc.1",
      "ARG CODEX_VERSION=0.144.6 extra",
    ]) {
      const result = runHelper(`${declaration}\nFROM scratch\n`);
      expect(result.exitCode, declaration).not.toBe(0);
      expect(result.stderr).toContain("must have one stable MAJOR.MINOR.PATCH default");
    }
  });

  test("rejects Git SHAs that are not exactly 40 hexadecimal characters", () => {
    for (const sha of [
      "abcdef012345",
      "abcdef0123456789abcdef0123456789abcdef0",
      "abcdef0123456789abcdef0123456789abcdef012",
      "zbcdef0123456789abcdef0123456789abcdef01",
    ]) {
      const result = runHelper("ARG CODEX_VERSION=0.144.6\nFROM scratch\n", sha);
      expect(result.exitCode, sha).not.toBe(0);
      expect(result.stderr).toContain("exactly 40 hexadecimal characters");
    }
  });
});

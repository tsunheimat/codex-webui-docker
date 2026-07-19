import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;

describe("CODEX_HOME init contract", () => {
  test("overwrites config and OAuth atomically while preserving other state", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "codex-webui-init-"));
    const codexHome = join(fixture, "codex-home");
    const userHome = join(codexHome, "home");
    const source = join(fixture, "source");
    mkdirSync(codexHome);
    mkdirSync(userHome);
    mkdirSync(source);
    writeFileSync(join(codexHome, "config.toml"), "old config\n");
    writeFileSync(join(codexHome, "auth.json"), '{"old":true}\n');
    writeFileSync(join(codexHome, "history.jsonl"), "preserve me\n");
    writeFileSync(join(userHome, ".gitconfig"), "[user]\n\tname = Preserve Me\n");
    writeFileSync(join(source, "config.toml"), "model = \"gpt-5\"\n");
    writeFileSync(join(source, "auth.json"), '{"fixture":"new auth"}\n');

    try {
      const process = Bun.spawn(["/bin/sh", join(root, "container-init.sh")], {
        cwd: root,
        env: {
          ...globalThis.process.env,
          CODEX_HOME: codexHome,
          CODEX_USER_HOME: userHome,
          CODEX_CONFIG_SOURCE: join(source, "config.toml"),
          CODEX_AUTH_SOURCE: join(source, "auth.json"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(process.stderr).text();
      expect(await process.exited, stderr).toBe(0);
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe("model = \"gpt-5\"\n");
      expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe('{"fixture":"new auth"}\n');
      expect(readFileSync(join(codexHome, "history.jsonl"), "utf8")).toBe("preserve me\n");
      expect(readFileSync(join(userHome, ".gitconfig"), "utf8")).toBe("[user]\n\tname = Preserve Me\n");
      expect(statSync(join(codexHome, "config.toml")).mode & 0o777).toBe(0o600);
      expect(statSync(join(codexHome, "auth.json")).mode & 0o777).toBe(0o600);
      expect(statSync(userHome).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

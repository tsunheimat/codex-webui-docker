import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(root, ".github", "workflows", "container-image.yml"), "utf8");

describe("container image workflow contract", () => {
  test("passes the actual masked bearer token to the manifest request", () => {
    const maskCommand = "printf '::add-mask::%s\\n' \"$registry_token\"";
    const authorizationHeader = '--header "Authorization: Bearer ${registry_token}"';
    const tokenPrintLines = workflow
      .split("\n")
      .filter((line) => line.includes("registry_token") && /\b(?:echo|printf)\b/.test(line))
      .map((line) => line.trim());

    expect(workflow).toContain(maskCommand);
    expect(workflow).toContain(authorizationHeader);
    expect(workflow.indexOf(maskCommand)).toBeLessThan(workflow.indexOf(authorizationHeader));
    expect(workflow).not.toContain("Authorization: Bearer ***");
    expect(workflow).not.toContain('cat "$token_response"');
    expect(tokenPrintLines).toEqual([maskCommand]);
  });

  test("maps only 200 to no push and 404 to push while failing other statuses", () => {
    const caseMatch = workflow.match(/case "\$manifest_status" in([\s\S]*?)\n\s+esac/);
    expect(caseMatch).not.toBeNull();

    const caseBlock = caseMatch?.[1] ?? "";
    expect(caseBlock).toMatch(/200\)[\s\S]*?printf 'push=false\\n'/);
    expect(caseBlock).toMatch(/404\)[\s\S]*?printf 'push=true\\n'/);
    expect(caseBlock).toMatch(/\*\)[\s\S]*?fail "manifest probe returned unexpected HTTP status \$\{manifest_status\}"/);
    expect([...caseBlock.matchAll(/printf 'push=(true|false)\\n'/g)].map((match) => match[1])).toEqual(["false", "true"]);
    expect(workflow).toContain("push: ${{ steps.registry_probe.outputs.push }}");
  });

  test("serializes the complete workflow per commit without cancelling runs", () => {
    const concurrency = workflow.match(/^concurrency:\n((?: {2}.+\n)+)\npermissions:/m);
    expect(concurrency?.[1].trimEnd()).toBe(
      "  group: container-image-${{ github.sha }}\n  cancel-in-progress: false",
    );
    expect(workflow.match(/^concurrency:/gm)).toHaveLength(1);
    expect(workflow).not.toMatch(/^\s+cancel-in-progress:\s*true\s*$/m);
  });

  test("runs on every push with the sole linux/amd64 version-SHA image tag", () => {
    expect(workflow.match(/^on:.*$/gm)).toEqual(["on: push"]);
    expect(workflow).not.toMatch(/^\s+if:/m);
    expect(workflow).toContain('tag="$(./scripts/container-image-tag.sh Dockerfile "$GITHUB_SHA")"');

    const platforms = [...workflow.matchAll(/^\s+platforms:\s*(\S+)\s*$/gm)].map((match) => match[1]);
    const tags = [...workflow.matchAll(/^\s+tags:\s*(.+)$/gm)].map((match) => match[1].trim());
    expect(platforms).toEqual(["linux/amd64"]);
    expect(tags).toEqual(["ghcr.io/tsunheimat/codex-webui-docker:${{ steps.image_tag.outputs.tag }}"]);
  });

  test("uses only GITHUB_TOKEN with the minimal workflow permissions", () => {
    const permissions = workflow.match(/^permissions:\n((?: {2}.+\n)+)\njobs:/m);
    expect(permissions?.[1].trimEnd()).toBe("  contents: read\n  packages: write");
    expect(workflow.match(/^permissions:/gm)).toHaveLength(1);

    const secretNames = [...workflow.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]);
    expect(secretNames.length).toBeGreaterThan(0);
    expect(new Set(secretNames)).toEqual(new Set(["GITHUB_TOKEN"]));
  });
});

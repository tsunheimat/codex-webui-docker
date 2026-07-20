import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const publication = readFileSync(join(root, ".github", "workflows", "container-image.yml"), "utf8");
const release = readFileSync(join(root, ".github", "workflows", "codex-version.yml"), "utf8");
const deploymentDocs = readFileSync(join(root, "deploy", "k3s", "README.md"), "utf8");

describe("container image workflow contract", () => {
  test("retains direct push publication and exposes the same logic through workflow_call", () => {
    expect(publication).toMatch(/^on:\n  push:\n  workflow_call:/m);
    expect(publication).toContain("      source_sha:");
    expect(publication).toContain("      publish_latest:");
    expect(publication).toContain("  group: container-image-${{ inputs.source_sha || github.sha }}");
    expect(publication).toContain("  cancel-in-progress: false");
    expect(publication).toContain("      SOURCE_SHA: ${{ inputs.source_sha || github.sha }}");
    expect(publication).toContain("          ref: ${{ env.SOURCE_SHA }}");
    expect(publication).toContain('resolved_source_sha="$(git rev-parse "${SOURCE_SHA}^{commit}")"');
    expect(publication).toContain('tag="$(./scripts/container-image-tag.sh Dockerfile "$checked_out_sha")"');
  });

  test("publishes latest for every non-deletion Git tag and never for a branch push", () => {
    const latestDecision =
      "${{ inputs.publish_latest || (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/') && github.event.deleted == false) }}";

    expect(publication).toContain(`      PUBLISH_LATEST: ${latestDecision}`);
    expect(publication).toContain('            "$PUBLISH_LATEST" >> "$GITHUB_OUTPUT"');
    expect(publication).not.toMatch(/github\.ref_name/);
    expect(publication).not.toMatch(/refs\/heads/);
  });

  test("never replaces immutable tags and skips all build work for complete state", () => {
    const setupCondition =
      "if: steps.registry_probe.outputs.push == 'true' || steps.registry_probe.outputs.update_latest == 'true'";
    const buildCondition = "if: steps.registry_probe.outputs.push == 'true'";
    const latestCondition = "if: steps.registry_probe.outputs.update_latest == 'true'";

    expect(publication).toContain("./scripts/registry-manifest-state.sh \\");
    expect(publication).toContain(setupCondition);
    expect(publication).toContain(buildCondition);
    expect(publication).toContain(latestCondition);
    expect(publication.indexOf("      - name: Set up Docker Buildx")).toBeLessThan(
      publication.indexOf("      - name: Build and publish missing immutable image"),
    );
    expect(publication.indexOf("      - name: Build and publish missing immutable image")).toBeLessThan(
      publication.indexOf("      - name: Point latest at tagged commit"),
    );
    expect(publication).toContain("          push: true");
    expect(publication).not.toContain("push: ${{ steps.registry_probe.outputs.push }}");
    expect(publication).not.toMatch(/docker\s+(?:buildx\s+)?(?:build|push).*--force/i);
  });

  test("keeps the sole linux/amd64 version-SHA tag and digest-based latest alias", () => {
    const platforms = [...publication.matchAll(/^\s+platforms:\s*(\S+)\s*$/gm)].map((match) => match[1]);
    const tags = [...publication.matchAll(/^\s+tags:\s*(.+)$/gm)].map((match) => match[1].trim());

    expect(platforms).toEqual(["linux/amd64"]);
    expect(tags).toEqual(["ghcr.io/tsunheimat/codex-webui-docker:${{ steps.image_tag.outputs.tag }}"]);
    expect(publication).toContain("          docker buildx imagetools create \\");
    expect(publication).toContain('            --tag "${IMAGE_NAME}:latest" \\');
    expect(publication).toContain('            "${IMAGE_NAME}:${IMMUTABLE_TAG}"');
  });

  test("uses only GITHUB_TOKEN and grants publication only the required permissions", () => {
    const permissions = publication.match(/^permissions:\n((?: {2}.+\n)+)\njobs:/m);
    expect(permissions?.[1].trimEnd()).toBe("  contents: read\n  packages: write");

    const allWorkflowText = `${publication}\n${release}`;
    const secretNames = [...allWorkflowText.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(
      (match) => match[1],
    );
    expect(secretNames.length).toBeGreaterThan(0);
    expect(new Set(secretNames)).toEqual(new Set(["GITHUB_TOKEN"]));
  });
});

describe("automatic Codex release workflow", () => {
  test("runs at minute 17 hourly and by manual dispatch with write permissions", () => {
    expect(release).toContain("  schedule:\n    - cron: '17 * * * *'\n  workflow_dispatch:");
    expect(release).toContain("  group: codex-version-release\n  cancel-in-progress: false");

    const permissions = release.match(/^permissions:\n((?: {2}.+\n)+)\njobs:/m);
    expect(permissions?.[1].trimEnd()).toBe("  contents: write\n  packages: write");
  });

  test("treats npm dist-tags.latest as authoritative and fails before reconciliation on npm errors", () => {
    const npmRead = "view @openai/codex dist-tags.latest " + "\\";
    const npmRegistry = "--registry=https://registry.npmjs.org " + "\\";
    const failure = "Failed to read @openai/codex dist-tags.latest from npm.";
    const reconcile = './scripts/codex-version-reconcile.sh Dockerfile "$metadata" > "$result"';

    expect(release).toContain(npmRead);
    expect(release).toContain(npmRegistry);
    expect(release).toContain(failure);
    expect(release).toContain(reconcile);
    expect(release.indexOf(npmRead)).toBeLessThan(release.indexOf(failure));
    expect(release.indexOf(npmRead)).toBeLessThan(release.indexOf(npmRegistry));
    expect(release.indexOf(npmRegistry)).toBeLessThan(release.indexOf(failure));
    expect(release.indexOf(failure)).toBeLessThan(release.indexOf(reconcile));
  });

  test("commits only the Dockerfile to main and creates the namespaced release tag", () => {
    expect(release).toContain("if [[ \"${#changed_files[@]}\" -ne 1 || \"${changed_files[0]}\" != 'Dockerfile' ]]");
    expect(release).toContain("            git add -- Dockerfile");
    expect(release).toContain('            git commit -m "chore: update Codex to ${VERSION}"');
    expect(release).toContain("            git push origin HEAD:main");
    expect(release).toContain('          release_tag="codex-v${VERSION}"');
    expect(release).toContain('            git tag "$release_tag" "$source_sha"');
    expect(release).toContain('            git push origin "refs/tags/${release_tag}"');
    expect(release).not.toMatch(/git push[^\n]*(?:--force|-f\b)/);
  });

  test("reuses an existing valid release tag and invokes publication in the same run", () => {
    const existingTag = 'if git show-ref --verify --quiet "refs/tags/${release_tag}"; then';
    const calledWorkflow = "uses: ./.github/workflows/container-image.yml";

    expect(release).toContain(existingTag);
    expect(release).toContain('source_sha="$(git rev-list -n 1 "$release_tag")"');
    expect(release).toContain("git merge-base --is-ancestor \"$source_sha\" HEAD");
    expect(release).toContain(calledWorkflow);
    expect(release).toContain("      source_sha: ${{ needs.reconcile.outputs.source_sha }}");
    expect(release).toContain("      publish_latest: true");
    expect(release.indexOf(existingTag)).toBeLessThan(release.indexOf(calledWorkflow));
  });

  test("documents fail-closed detection, recovery, no-op, token, and repository-policy prerequisites", () => {
    const docs = deploymentDocs.replace(/\s+/g, " ");

    expect(docs).toContain("At minute 17 of every hour, and on manual `workflow_dispatch`");
    expect(docs).toContain("That single npm dist-tag is authoritative");
    expect(docs).toContain("any attempted downgrade fail the run");
    expect(docs).toContain("If the namespaced release tag is missing, it is created");
    expect(docs).toContain("they do not create a commit, move the release tag, set up Buildx, rebuild, or rewrite the alias");
    expect(docs).toContain("`contents: write` and `packages: write`");
    expect(docs).toContain("Branch protection or rulesets for `main` must allow `github-actions[bot]` to push");
    expect(docs).toContain("No personal access token or long-lived registry credential is used");
    expect(docs).toContain("Every non-deletion Git tag push, regardless of tag name, updates `latest`");
    expect(docs).toContain("Branch pushes never create or update `latest`");
    expect(docs).toContain("never republishes or replaces that immutable tag");
  });
});

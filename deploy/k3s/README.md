# Single-user k3s deployment

> [!WARNING]
> This manifest deliberately treats the entire cluster-internal network as
> trusted. Any Pod that can reach the `codex-webui` ClusterIP can connect
> directly, bypass the external OIDC proxy, and obtain WebUI and terminal
> access. There is no backend token or NetworkPolicy in this deployment. It is
> valid only when the operator explicitly accepts that trusted-cluster
> assumption.

This deployment runs exactly one Codex WebUI Pod. The WebUI process owns one
`codex app-server --stdio` child process. The `codex-home` and `workspace`
claims are separate, and the `Recreate` strategy prevents a rollout from
starting a replacement Pod before the old Pod has stopped.

The Service is ClusterIP-only. The manifest deliberately does not include an
Ingress, HTTPRoute, OIDC proxy, namespace, registry workflow, NetworkPolicy, or
backend credential. User-facing traffic must go through an
authentication-enforcing reverse proxy, but that proxy does not protect the
backend from other Pods with cluster-internal connectivity.

## Build the image

The Dockerfile pins Bun `1.3.14`, Node.js `24.14.1`, Codex CLI through its
single `ARG CODEX_VERSION`, and build-only node-gyp `11.5.0`. The
dependency-stage global node-gyp installation and compiler toolchain are not
copied into the final runtime image. Node's npm and npx remain available
alongside Bun for normal mounted-project development workflows. Build the image
without passing credentials into the build:

```bash
docker build --pull --tag codex-webui:0.2.0 .
```

Make that exact tag available to every node that may run the Pod, or replace
both `image: codex-webui:0.2.0` fields in `deployment.yaml` with an immutable
image reference available to the cluster. The init and main containers must
use the same image.

## Published GHCR image

Every GitHub push, whether it updates a branch or a tag, reconciles exactly one
`linux/amd64` image for `ghcr.io/tsunheimat/codex-webui-docker`. Its immutable
tag is the Dockerfile's `ARG CODEX_VERSION` value followed by the first 12
hexadecimal characters of the pushed commit SHA:

```text
ghcr.io/tsunheimat/codex-webui-docker:<CODEX_VERSION>-<12-character-commit-sha>
```

For example, a Dockerfile version of `0.144.6` and a commit beginning with
`c126a8cf1c4c` produce the immutable tag `0.144.6-c126a8cf1c4c`. Before every
build, the workflow uses its short-lived `GITHUB_TOKEN` to perform an
authenticated GHCR manifest probe. A `404` permits exactly one build and push.
A `200` skips the build completely, so the workflow never republishes or
replaces that immutable tag. Authentication, network, token-exchange,
malformed-response, missing-digest, and unexpected-status failures stop the
job.

Every non-deletion Git tag push, regardless of tag name, updates `latest` only
after the tagged commit's immutable image has been published or confirmed to
exist. Deleting a tag does not update the alias because there is no longer a
tagged commit to publish. The workflow compares the registry digests and only
changes `latest` when it is missing or points elsewhere. It makes `latest`
refer to the immutable image without rebuilding or replacing the immutable
tag. Branch pushes never create or update `latest`, and the workflow does not
publish branch-name or Git-tag-name aliases. Unlike the version-SHA tag,
`latest` is intentionally mutable; if tagged commits publish concurrently, the
alias operation that completes last determines its final value. Deployments
that need repeatability should continue to use the immutable version-SHA tag.

Workflow-level concurrency is keyed by the full source commit SHA with
cancellation disabled, so overlapping branch, tag, called-workflow, or rerun
executions for the same commit serialize the complete probe, conditional
build, immutable push, and optional alias repair. The later run waits; after
the first run publishes, it observes the complete registry state and exits
without setting up Buildx or rebuilding. Consequently, rerunning a workflow or
pushing the same commit through another ref leaves an already-published
immutable tag unchanged. The repository's helper prints the exact tag and
rejects ambiguous Dockerfile declarations or invalid commit SHAs:

```bash
scripts/container-image-tag.sh Dockerfile <full-40-character-commit-sha>
```

## Automatic Codex releases

At minute 17 of every hour, and on manual `workflow_dispatch`, the Codex
release workflow asks npm for `@openai/codex`'s `dist-tags.latest` value. That
single npm dist-tag is authoritative. Both the Dockerfile version and npm's
answer must be an exact stable `MAJOR.MINOR.PATCH` value with no prerelease,
build metadata, missing component, or leading zero. Network failures,
malformed responses, and any attempted downgrade fail the run without changing
Git or GHCR.

If npm reports a newer stable version, the workflow changes the Dockerfile's
single `ARG CODEX_VERSION`, commits that one file to `main`, and creates the
lightweight namespaced Git tag `codex-v<version>`. It then calls the shared
container publication workflow directly for that release commit and reconciles
`latest`. It does not depend on a `GITHUB_TOKEN`-authenticated commit or tag
push starting a second workflow.

The same run is safe to retry. If the namespaced release tag is missing, it is
created. If the immutable image is missing, it is built and pushed. If
`latest` is missing or has another digest, the alias is repaired from the
immutable image. Once the tag, immutable image, and `latest` all exist and
agree, later scheduled or manual runs perform only the npm and registry checks;
they do not create a commit, move the release tag, set up Buildx, rebuild, or
rewrite the alias.

Both workflows use only the repository's short-lived `GITHUB_TOKEN`. The
repository's Actions workflow-token policy must allow the requested write
permissions. The release workflow requires `contents: write` and
`packages: write`; the called publication workflow requires `contents: read`
and `packages: write`. Branch protection or rulesets for `main` must allow
`github-actions[bot]` to push the version commit without a pull request, and
tag rules must allow it to create `codex-v*` tags. If any policy blocks those
operations, the workflow fails closed and an administrator must change the
repository policy or apply the release commit and tag through an approved
process. No personal access token or long-lived registry credential is used.

The checked-in manifest deliberately retains the local
`codex-webui:0.2.0` development image, so it never points at a future or moving
registry tag. For a declarative k3s deployment, set a Kustomize image override
in an operator-owned overlay (substitute the selected immutable tag):

```yaml
images:
  - name: codex-webui
    newName: ghcr.io/tsunheimat/codex-webui-docker
    newTag: <CODEX_VERSION>-<12-character-commit-sha>
```

That single Kustomize image rule updates both the init container and the main
container because both use the image name `codex-webui`. Alternatively, after
the Deployment exists, update both containers together:

```bash
IMAGE='ghcr.io/tsunheimat/codex-webui-docker:<immutable-tag>'
kubectl set image deployment/codex-webui \
  initialize-codex-home="$IMAGE" \
  webui="$IMAGE"
```

The first GHCR publication creates a private package by default; package
visibility and repository access are managed in GitHub's package settings. A
public GHCR package can be pulled anonymously, so the Pod does not need an
`imagePullSecret`. A private package requires registry credentials with package
read access on every node that may pull it. Create that pull Secret out of band
in the Deployment's namespace, never commit it, and add its name to the Pod
template in the operator-owned overlay:

```yaml
spec:
  template:
    spec:
      imagePullSecrets:
        - name: ghcr-pull
```

The publishing workflow itself uses only the short-lived repository
`GITHUB_TOKEN`; a cluster pull credential is a separate operator-owned input
and is not included in this repository.

## Create the operator-owned inputs

The Deployment expects these existing objects in its namespace:

- ConfigMap `codex-webui-codex-config`, key `config.toml`
- Secret `codex-webui-oauth`, key `auth.json`

Create them from files without placing token material in Git or shell command
arguments:

```bash
kubectl create configmap codex-webui-codex-config \
  --from-file=config.toml=/absolute/path/to/config.toml \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic codex-webui-oauth \
  --from-file=auth.json=/absolute/path/to/auth.json \
  --dry-run=client -o yaml | kubectl apply -f -
```

Do not use `--from-literal` for `auth.json`, print the generated Secret YAML,
or commit it. The operator is responsible for making the OAuth Secret current
before every Pod start. Updating the Secret does not restart an existing Pod
and does not change the already-copied file in a running container.

On every Pod start, the non-root init container:

1. requires both mounted source files to be non-empty;
2. writes temporary files on the persistent CODEX_HOME claim;
3. sets mode `0600`; and
4. atomically replaces only `/codex-home/config.toml` and
   `/codex-home/auth.json`.

It also creates `/codex-home/home` with mode `0700`. The main container uses
that persistent writable directory as `HOME`, so normal user state such as
`~/.ssh`, `~/.gitconfig`, shell history, and caches survives Pod replacement.
`CODEX_HOME` remains `/codex-home`, and the bounded browse root remains
`/workspace`.

All other CODEX_HOME and home files survive restarts. The init contract
intentionally does not merge configuration or refresh OAuth credentials.

## Validate and apply

Render and validate locally before applying:

```bash
kubectl kustomize deploy/k3s >/tmp/codex-webui-k3s.yaml
kubectl apply --dry-run=client --validate=false -f /tmp/codex-webui-k3s.yaml
```

When the image and operator-owned inputs are ready, an operator may apply the
directory in the intended namespace:

```bash
kubectl apply -k deploy/k3s
```

The two PVC sizes are starting values. Change them before the first apply if
needed. Both claims default to the cluster's default StorageClass; for k3s this
is commonly `local-path`.

## Trust boundary

The Pod sets `CODEX_WEBUI_TRUSTED_PROXY=true`. In that explicit mode the WebUI
does not enforce its password/token credentials for HTTP, the agent WebSocket,
or the terminal WebSocket. Same-origin checks remain active. The mode also
makes the Codex account endpoint available through the proxy. The proxy and
network path are therefore the user-facing auth boundary. Do not expose the
Pod or ClusterIP Service outside the accepted trusted-cluster boundary through
an unauthenticated route, and preserve the external Host header when proxying
requests.

OIDC protects only traffic that actually traverses that proxy. Because the
backend has no independent credential check in trusted-proxy mode, every Pod
that can directly reach the ClusterIP has equivalent WebUI and terminal access.
This is the accepted trust boundary for this manifest; operators who cannot
trust all cluster-internal workloads must not deploy it as written.

The image itself does not enable trusted-proxy mode, so localhost, password,
and compatibility-token behavior remain the defaults outside this manifest.
The folder browser, file search, workspace context, and terminal working
directory are bounded to `/workspace`; canonical-path checks reject traversal
and symlink escapes.

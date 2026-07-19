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

The Dockerfile pins Bun `1.3.14`, Node.js `24.14.1`, Codex CLI `0.144.6`, and
build-only node-gyp `11.5.0`. The dependency-stage global node-gyp installation
and compiler toolchain are not copied into the final runtime image. Node's npm
and npx remain available alongside Bun for normal mounted-project development
workflows. Build the image without passing credentials into the build:

```bash
docker build --pull --tag codex-webui:0.2.0 .
```

Make that exact tag available to every node that may run the Pod, or replace
both `image: codex-webui:0.2.0` fields in `deployment.yaml` with an immutable
image reference available to the cluster. The init and main containers must
use the same image.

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

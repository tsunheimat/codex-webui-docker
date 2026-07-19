# syntax=docker/dockerfile:1

ARG BUN_VERSION=1.3.14
ARG NODE_VERSION=24.14.1
ARG NODE_GYP_VERSION=11.5.0
FROM oven/bun:${BUN_VERSION}-debian AS bun-runtime

FROM node:${NODE_VERSION}-bookworm-slim AS dependencies

ARG NODE_GYP_VERSION=11.5.0

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
RUN apt-get update \
    && apt-get install --yes --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global "node-gyp@${NODE_GYP_VERSION}" \
    && test "$(node-gyp --version)" = "v${NODE_GYP_VERSION}"
ENV npm_config_node_gyp=/usr/local/lib/node_modules/node-gyp/bin/node-gyp.js \
    NODE_GYP_FORCE_PYTHON=/usr/bin/python3
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production \
    && test ! -e node_modules/node-gyp

FROM node:${NODE_VERSION}-bookworm-slim AS runtime

ARG BUN_VERSION=1.3.14
ARG NODE_VERSION=24.14.1
ARG CODEX_VERSION=0.144.6

LABEL org.opencontainers.image.title="Codex WebUI" \
      org.opencontainers.image.description="Single-user WebUI bridge for Codex app-server" \
      org.opencontainers.image.version="0.2.0"

RUN apt-get update \
    && apt-get install --yes --no-install-recommends bash ca-certificates git openssh-client tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun

RUN npm install --global "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && test "$(node --version)" = "v${NODE_VERSION}" \
    && npm --version > /dev/null \
    && npx --version > /dev/null \
    && test "$(bun --version)" = "${BUN_VERSION}" \
    && test "$(codex --version)" = "codex-cli ${CODEX_VERSION}" \
    && ! command -v node-gyp \
    && ! command -v make \
    && ! command -v gcc \
    && ! command -v g++

WORKDIR /app
COPY package.json bun.lock ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .

RUN groupadd --gid 10001 codex \
    && mkdir -p /codex-home/home /workspace \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /codex-home/home --shell /bin/bash codex \
    && chmod 0555 /app/container-init.sh \
    && chown 10001:10001 /codex-home /codex-home/home /workspace \
    && chmod 0700 /codex-home/home

ENV HOME=/codex-home/home \
    CODEX_HOME=/codex-home \
    CODEX_AUTH_PATH=/codex-home/auth.json \
    CODEX_WEBUI_BROWSE_ROOT=/workspace \
    CODEX_WEBUI_CWD=/workspace \
    CODEX_WEBUI_REVIEW_ROOT=/workspace \
    CODEX_WEBUI_RUNTIME_DIR=/tmp/codex-webui \
    XDG_CACHE_HOME=/codex-home/home/.cache \
    HISTFILE=/codex-home/home/.bash_history \
    SHELL=/bin/bash \
    TMPDIR=/tmp \
    PORT=8899

USER 10001:10001
EXPOSE 8899
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "run", "server.ts"]

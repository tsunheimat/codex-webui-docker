import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = mkdtempSync(join(tmpdir(), "codex-webui-trusted-proxy-"));
const fakeCodex = join(fixture, "codex");
let serverProcess;
const sockets = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") return reject(new Error("Could not allocate test port"));
      probe.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitFor(check, timeout = 15_000) {
  const started = Date.now();
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch { /* Server may still be starting. */ }
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for trusted-proxy test server");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function openWebSocket(port, path) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers: {
      host: "codex.example.com",
      origin: "https://codex.example.com",
      "x-forwarded-for": "198.51.100.20",
    },
  });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

try {
  writeFileSync(fakeCodex, `#!/usr/bin/env node
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: message.id, result: { serverInfo: { name: "fake-codex" } } }) + "\\n");
  }
});
`);
  chmodSync(fakeCodex, 0o755);

  const port = await freePort();
  serverProcess = spawn("bun", ["run", "server.ts"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: String(port),
      PATH: `${fixture}:${process.env.PATH || ""}`,
      SHELL: "/bin/sh",
      CODEX_WEBUI_PASSWORD: "",
      CODEX_WEBUI_ACCESS_TOKEN: "",
      CODEX_WEBUI_TRUSTED_PROXY: "true",
      CODEX_WEBUI_BROWSE_ROOT: fixture,
      CODEX_WEBUI_CWD: dirname(fixture),
      CODEX_WEBUI_REVIEW_ROOT: fixture,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  serverProcess.stderr.on("data", chunk => { stderr += String(chunk); });

  const externalHeaders = {
    host: "codex.example.com",
    origin: "https://codex.example.com",
    "x-forwarded-for": "198.51.100.20",
  };
  const status = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/auth/status`, { headers: externalHeaders });
    if (!response.ok) return undefined;
    const body = await response.json();
    return body.authenticated ? body : undefined;
  });
  if (status.passwordRequired !== false) throw new Error("Trusted proxy unexpectedly requires the built-in password");

  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/ready`, { headers: externalHeaders });
    return response.ok ? true : undefined;
  });

  const folders = await fetch(`http://127.0.0.1:${port}/api/folders`, { headers: externalHeaders });
  if (!folders.ok || (await folders.json()).path !== fixture) throw new Error("HTTP browse root was not available through trusted-proxy mode");

  const config = await fetch(`http://127.0.0.1:${port}/api/config`, { headers: externalHeaders }).then(response => response.json());
  if (config.defaultCwd !== fixture) throw new Error("Config API exposed a default cwd outside the browse root");
  const context = await fetch(`http://127.0.0.1:${port}/api/workspace/context`, { headers: externalHeaders }).then(response => response.json());
  if (context.cwd !== fixture) throw new Error("Workspace API did not use the bounded default cwd");
  const files = await fetch(`http://127.0.0.1:${port}/api/files/search?query=codex`, { headers: externalHeaders }).then(response => response.json());
  if (files.cwd !== fixture) throw new Error("File API did not use the bounded default cwd");

  const agent = await openWebSocket(port, "/ws");
  const terminal = await openWebSocket(port, "/terminal");
  agent.close();
  terminal.close();

  console.log("trusted-proxy HTTP, agent WebSocket, and terminal WebSocket checks passed");
} catch (error) {
  if (serverProcess && !serverProcess.killed) serverProcess.kill("SIGTERM");
  throw error;
} finally {
  for (const socket of sockets) socket.terminate();
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill("SIGTERM");
    await Promise.race([
      new Promise(resolve => serverProcess.once("exit", resolve)),
      new Promise(resolve => setTimeout(resolve, 5_000)),
    ]);
    if (serverProcess.exitCode === null) serverProcess.kill("SIGKILL");
  }
  rmSync(fixture, { recursive: true, force: true });
}

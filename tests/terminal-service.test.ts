import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { createTerminalSession, normalizeTerminalResize, resolveTerminalCwd } from '../terminal-service.js';

describe('terminal service', () => {
  test('accepts bounded PTY sizes and rejects malformed resize messages', () => {
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 32 })).toEqual({ cols: 120, rows: 32 });
    expect(normalizeTerminalResize({ type: 'resize', cols: 0, rows: 32 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 5000 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'data', cols: 120, rows: 32 })).toBeNull();
  });

  test('keeps terminal cwd inside the same allowed browse roots', () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-webui-terminal-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'codex-webui-terminal-outside-'));
    const projects = join(root, 'projects');
    const workspace = join(projects, 'codex-webui');
    mkdirSync(workspace, { recursive: true });
    try {
      expect(resolveTerminalCwd(workspace, [root], projects)).toBe(realpathSync(workspace));
      expect(resolveTerminalCwd(outside, [root], projects)).toBe(realpathSync(projects));
      expect(resolveTerminalCwd(null, [root], projects)).toBe(realpathSync(projects));
      expect(resolveTerminalCwd(null, [root], outside)).toBe(realpathSync(root));
      expect(resolveTerminalCwd(outside, [root], outside)).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('reports a missing PTY worker runtime without crashing the server', async () => {
    const previous = process.env.CODEX_WEBUI_NODE;
    const cwd = mkdtempSync(join(tmpdir(), 'codex-webui-terminal-worker-'));
    process.env.CODEX_WEBUI_NODE = '/definitely/missing/codex-webui-node';
    try {
      const result = await new Promise(resolve => {
        const session = createTerminalSession({
          cwd,
          onData: () => {},
          onExit: event => { session.kill(); resolve(event); },
        });
      });
      expect(result.exitCode).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.CODEX_WEBUI_NODE;
      else process.env.CODEX_WEBUI_NODE = previous;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// SPDX-License-Identifier: Apache-2.0
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { appError, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it, vi } from 'vitest';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { FsEcosystemScanner, type McpToolLister } from './ecosystem-scanner.js';

const FAKE_TOKEN = 'fake-token-value-0001';
const FAKE_HEADER_VALUE = 'Bearer fake-header-value-0002';
const FAKE_URL_SECRET = 'fake-url-secret-0003';

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function put(root: string, relative: string, content: string): Promise<string> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

function gitTracking(
  tracked: readonly string[],
): (spec: ProcessSpec) => Promise<Result<ProcessResult>> {
  return () =>
    Promise.resolve(ok({ exitCode: 0, stdout: tracked.join('\0'), stderr: '', durationMs: 1 }));
}

function logger(): { warn: ReturnType<typeof vi.fn> } {
  return { warn: vi.fn() };
}

async function fixture(): Promise<{ home: string; codeRoot: string; repo: string }> {
  const home = await tempDir('amb-scan-home-');
  const codeRoot = await tempDir('amb-scan-code-');
  const repo = path.join(codeRoot, 'service');
  await put(
    home,
    '.cursor/mcp.json',
    JSON.stringify({
      mcpServers: {
        search: {
          command: 'node',
          args: ['--token', FAKE_TOKEN],
          env: { SEARCH_API_KEY: FAKE_TOKEN },
        },
        remote: {
          url: `https://example.test/mcp?key=${FAKE_URL_SECRET}`,
          headers: { Authorization: FAKE_HEADER_VALUE },
        },
      },
    }),
  );
  await put(home, '.cursor/skills/alpha/SKILL.md', '# Alpha skill\nDo the thing.\n');
  await put(home, '.claude/CLAUDE.md', '# Personal guidance\n');
  await put(home, '.claude/.credentials.json', JSON.stringify({ token: FAKE_TOKEN }));
  await put(repo, '.git/HEAD', 'ref: refs/heads/main\n');
  await put(repo, 'AGENTS.md', '# Repo guidance\n');
  await put(repo, 'packages/inner/AGENTS.md', '# Nested guidance\n');
  await put(
    repo,
    '.cursor/rules/style.mdc',
    '---\nalwaysApply: false\n---\nPrefer small functions.\n',
  );
  await put(repo, '.cursor/rules/local.mdc', 'Local rule only.\n');
  await put(repo, 'node_modules/pkg/AGENTS.md', '# Must not be scanned\n');
  return { home, codeRoot, repo };
}

describe('FsEcosystemScanner', () => {
  it('never exposes secret values in items, logger fields or errors and gives MCP configs no text', async () => {
    const { home, codeRoot } = await fixture();
    const log = logger();
    const lister: McpToolLister = {
      listTools: (server) =>
        Promise.resolve(
          ok(
            server === 'search'
              ? [
                  { name: 'query', capability: 'read' },
                  { name: 'index_documents', capability: 'unknown' },
                ]
              : [{ name: 'fetch', capability: 'read' }],
          ),
        ),
    };
    const scanner = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [codeRoot],
      toolLister: lister,
      logger: log,
      runProcess: gitTracking([]),
    });
    const report = await scanner.scanReport();
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    const serialised = JSON.stringify(report.value) + JSON.stringify(log.warn.mock.calls);
    expect(serialised).not.toContain(FAKE_TOKEN);
    expect(serialised).not.toContain(FAKE_HEADER_VALUE);
    expect(serialised).not.toContain(FAKE_URL_SECRET);
    expect(serialised).not.toContain('.credentials.json');

    const mcpItems = report.value.items.filter((item) => item.entry.kind === 'mcp-server');
    expect(mcpItems.map((item) => item.entry.path)).toEqual([
      '~/.cursor/mcp.json#remote',
      '~/.cursor/mcp.json#search',
    ]);
    for (const item of mcpItems) {
      expect('content' in item).toBe(false);
    }
    const search = report.value.mcpServers.find((server) => server.name === 'search');
    expect(search).toMatchObject({
      transport: 'command',
      authMethods: ['env'],
      envNames: ['SEARCH_API_KEY'],
      toolCount: 2,
      writeToolNames: ['index_documents'],
    });
    const remote = report.value.mcpServers.find((server) => server.name === 'remote');
    expect(remote).toMatchObject({
      transport: 'url',
      headerNames: ['Authorization'],
      authMethods: ['header', 'url_credentials'],
    });
  });

  it('reports no tool counts when the lister is absent or fails', async () => {
    const { home } = await fixture();
    const without = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [],
      logger: logger(),
      runProcess: gitTracking([]),
    });
    const failing = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [],
      toolLister: {
        listTools: () => Promise.resolve({ ok: false, error: appError('unavailable', 'down') }),
      },
      logger: logger(),
      runProcess: gitTracking([]),
    });
    for (const scanner of [without, failing]) {
      const report = await scanner.scanReport();
      expect(report.ok && report.value.mcpServers.every((s) => s.toolCount === null)).toBe(true);
      expect(report.ok && report.value.mcpServers.every((s) => s.writeToolNames === null)).toBe(
        true,
      );
    }
  });

  it('finds nested guidance and repository rules and marks git-tracked files as repository owned', async () => {
    const { home, codeRoot, repo } = await fixture();
    const scanner = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [codeRoot],
      logger: logger(),
      runProcess: gitTracking(['AGENTS.md', '.cursor/rules/style.mdc']),
    });
    const scanned = await scanner.scan();
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const byPath = new Map(scanned.value.map((item) => [item.entry.path, item]));
    const rootGuidance = byPath.get(path.join(repo, 'AGENTS.md'));
    const nested = byPath.get(path.join(repo, 'packages/inner/AGENTS.md'));
    const trackedRule = byPath.get(path.join(repo, '.cursor/rules/style.mdc'));
    const localRule = byPath.get(path.join(repo, '.cursor/rules/local.mdc'));
    expect(rootGuidance?.entry.owner).toBe('repo');
    expect(rootGuidance?.trackedInGit).toBe(true);
    expect(nested?.entry.owner).toBe('me');
    expect(trackedRule?.entry).toMatchObject({ kind: 'rule', scope: 'repo', owner: 'repo' });
    expect(trackedRule?.alwaysApply).toBe(false);
    expect(trackedRule?.entry.onDemandTokens).toBeGreaterThan(0);
    expect(localRule?.entry.alwaysOnTokens).toBeGreaterThan(0);
    expect([...byPath.keys()].some((key) => key.includes('node_modules'))).toBe(false);
    expect(byPath.get('~/.cursor/skills/alpha/SKILL.md')?.entry).toMatchObject({
      kind: 'skill',
      tool: 'cursor',
      scope: 'global',
      owner: 'me',
    });
    expect(byPath.get('~/.claude/CLAUDE.md')?.entry.kind).toBe('guidance');
  });

  it('does not follow a symbolic link that leaves the scanned root', async () => {
    const { home, codeRoot, repo } = await fixture();
    const outside = await tempDir('amb-scan-outside-');
    await put(outside, 'AGENTS.md', '# Outside the root\n');
    await symlink(path.join(outside, 'AGENTS.md'), path.join(repo, 'packages', 'linked-AGENTS.md'));
    await mkdir(path.join(repo, 'packages', 'escape'), { recursive: true });
    await symlink(
      path.join(outside, 'AGENTS.md'),
      path.join(repo, 'packages', 'escape', 'AGENTS.md'),
    );
    const log = logger();
    const scanner = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [codeRoot],
      logger: log,
      runProcess: gitTracking([]),
    });
    const report = await scanner.scanReport();
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    expect(report.value.items.some((item) => item.entry.path.includes('escape'))).toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)('reports an unreadable file as an error entry', async () => {
    const { home, codeRoot, repo } = await fixture();
    const locked = await put(repo, 'locked/AGENTS.md', '# Locked\n');
    await chmod(locked, 0o000);
    const scanner = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [codeRoot],
      logger: logger(),
      runProcess: gitTracking([]),
    });
    const report = await scanner.scanReport();
    await chmod(locked, 0o600);
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    expect(report.value.errors).toEqual([{ path: locked, status: 'error', reason: 'EACCES' }]);
    expect(report.value.items.some((item) => item.entry.path === locked)).toBe(false);
  });

  it('truncates guidance text at the file byte limit while hashing the whole file', async () => {
    const home = await tempDir('amb-scan-big-');
    const big = 'x'.repeat(300_000);
    await put(home, '.claude/CLAUDE.md', big);
    const scanner = new FsEcosystemScanner({
      homeDir: home,
      codeRoots: [],
      logger: logger(),
      runProcess: gitTracking([]),
    });
    const scanned = await scanner.scan();
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const item = scanned.value[0];
    expect(item?.entry.bytes).toBe(300_000);
    expect(item !== undefined && 'content' in item ? item.content?.length : 0).toBe(262_144);
  });
});

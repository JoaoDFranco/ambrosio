// SPDX-License-Identifier: Apache-2.0
import { assertLaunchArgsSafe, INTAKE_SHELL_ALLOWLIST } from '@ambrosio/domain-work';
import { describe, expect, it } from 'vitest';

import { buildIntakeHarness, type IntakeHarness } from './testing/intake-fakes';

const PROJECT = 'ABC';

function discovered(h: IntakeHarness): void {
  h.discovery.setOutput([
    { server: 'docs', tool: 'search', capability: 'read', description: 'Search docs' },
    { server: 'docs', tool: 'edit', capability: 'write' },
    { server: 'chat', tool: 'lookup', capability: 'unknown' },
    { server: 'extra', tool: 'unlocked', capability: 'read' },
  ]);
  h.lockfile.setLocked([
    { server: 'docs', tool: 'search' },
    { server: 'docs', tool: 'edit' },
    { server: 'chat', tool: 'lookup' },
  ]);
}

async function rows(
  h: IntakeHarness,
  projectId = PROJECT,
): Promise<readonly { id: string; tool: string; status: string; capability: string }[]> {
  const listed = await h.toolService.list(h.ctx, projectId);
  if (!listed.ok) {
    throw new Error(listed.error.message);
  }
  return listed.value;
}

describe('IntakeToolService.discover', () => {
  it('suggests discovered tools that the ecosystem lockfile pins and ignores the rest', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    const result = await h.toolService.discover(h.ctx, PROJECT);

    expect(result.ok && result.value.suggested).toBe(3);
    const listed = await rows(h);
    expect(listed.map((row) => row.tool).sort()).toEqual(['edit', 'lookup', 'search']);
    expect(listed.every((row) => row.status === 'suggested')).toBe(true);
  });

  it('does not suggest a tool it has already seen', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    await h.toolService.discover(h.ctx, PROJECT);
    const again = await h.toolService.discover(h.ctx, PROJECT);

    expect(again.ok && again.value.suggested).toBe(0);
    expect(await rows(h)).toHaveLength(3);
  });

  it('refuses unparsable discovery output and suggests nothing', async () => {
    const h = buildIntakeHarness();
    h.discovery.setOutput({ tools: 'not a list' });
    h.lockfile.setLocked([{ server: 'docs', tool: 'search' }]);
    const result = await h.toolService.discover(h.ctx, PROJECT);

    expect(!result.ok && result.error.code).toBe('unsupported');
    expect(await rows(h)).toHaveLength(0);
  });

  it('rejects discovery entries with unknown capabilities', async () => {
    const h = buildIntakeHarness();
    h.discovery.setOutput([{ server: 'docs', tool: 'search', capability: 'admin' }]);
    const result = await h.toolService.discover(h.ctx, PROJECT);

    expect(!result.ok && result.error.code).toBe('unsupported');
  });
});

describe('IntakeToolService.decide', () => {
  it('keeps a suggested tool out of the approved list until it is approved', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    await h.toolService.discover(h.ctx, PROJECT);
    const search = (await rows(h)).find((row) => row.tool === 'search');
    if (search === undefined) {
      throw new Error('missing tool');
    }

    const before = await h.uow.read((tx) => h.tools.approvedFor(tx, PROJECT));
    expect(before.ok && before.value).toHaveLength(0);

    const decided = await h.toolService.decide(h.ctx, search.id, { status: 'approved' });
    expect(decided.ok).toBe(true);
    const after = await h.uow.read((tx) => h.tools.approvedFor(tx, PROJECT));
    expect(after.ok && after.value.map((entry) => entry.tool)).toEqual(['search']);
  });

  it('scopes an approval to the project that approved it', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    await h.toolService.discover(h.ctx, PROJECT);
    await h.toolService.discover(h.ctx, 'XYZ');
    const search = (await rows(h)).find((row) => row.tool === 'search');
    if (search === undefined) {
      throw new Error('missing tool');
    }
    await h.toolService.decide(h.ctx, search.id, { status: 'approved' });

    const other = await h.uow.read((tx) => h.tools.approvedFor(tx, 'XYZ'));
    expect(other.ok && other.value).toHaveLength(0);
  });

  it('refuses to approve a write or unknown capability tool', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    await h.toolService.discover(h.ctx, PROJECT);
    const listed = await rows(h);
    for (const tool of ['edit', 'lookup']) {
      const row = listed.find((entry) => entry.tool === tool);
      if (row === undefined) {
        throw new Error('missing tool');
      }
      const result = await h.toolService.decide(h.ctx, row.id, { status: 'approved' });
      expect(!result.ok && result.error.code).toBe('forbidden');
    }
    const approved = await h.uow.read((tx) => h.tools.approvedFor(tx, PROJECT));
    expect(approved.ok && approved.value).toHaveLength(0);
  });

  it('lets a person deny any tool and keeps it out of the approved list', async () => {
    const h = buildIntakeHarness();
    discovered(h);
    await h.toolService.discover(h.ctx, PROJECT);
    const edit = (await rows(h)).find((row) => row.tool === 'edit');
    if (edit === undefined) {
      throw new Error('missing tool');
    }
    const denied = await h.toolService.decide(h.ctx, edit.id, { status: 'denied' });

    expect(denied.ok).toBe(true);
    const approved = await h.uow.read((tx) => h.tools.approvedFor(tx, PROJECT));
    expect(approved.ok && approved.value).toHaveLength(0);
  });

  it('reports an unknown tool as not found', async () => {
    const h = buildIntakeHarness();
    const result = await h.toolService.decide(h.ctx, 'missing', { status: 'approved' });

    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('intake launch safety', () => {
  it('never passes an auto-approve flag and runs research under a read-only policy', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem();
    const started = await h.intakeService.start(h.ctx, item.id, {});

    expect(started.ok).toBe(true);
    expect(h.turns.calls.length).toBeGreaterThan(0);
    for (const call of h.turns.calls) {
      expect(call.mode).toBe('ask');
      expect(call.launchArgs.some((arg) => arg.startsWith('--approve-mcps'))).toBe(false);
      expect(assertLaunchArgsSafe(call.launchArgs).ok).toBe(true);
      expect(call.policy.writeRoots).toEqual([]);
      expect(call.policy.network).toBe(false);
      for (const command of call.policy.shell.allow) {
        expect(INTAKE_SHELL_ALLOWLIST).toContain(command);
      }
    }
  });

  it('refuses launch arguments that auto-approve MCP servers', () => {
    const result = assertLaunchArgsSafe(['--approve-mcps']);

    expect(result.ok).toBe(false);
  });

  it('grants an approved read tool only to the project that approved it', async () => {
    const h = buildIntakeHarness();
    h.tools.seed({
      id: 'tool-1',
      projectId: 'OTHER',
      server: 'docs',
      tool: 'search',
      capability: 'read',
      status: 'approved',
      description: null,
      lastSeenAt: '2026-03-01T09:00:00.000Z',
    });
    const item = await h.seedItem();
    await h.intakeService.start(h.ctx, item.id, {});

    expect(h.turns.calls[0]?.policy.mcp.allow).toEqual([]);
  });
});

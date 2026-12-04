// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './before-mcp-execution.mjs';
import { HOOK_DENY_EXIT_CODE } from './lib/io.mjs';

const scriptPath = fileURLToPath(new URL('./before-mcp-execution.mjs', import.meta.url));

const basePolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: { allow: [], deny: [] },
  mcp: {
    allow: [
      { server: 'plugin-github-github', tool: 'pull_request_read' },
      { server: 'plugin-github-github', tool: 'create_pull_request' },
    ],
  },
  network: false,
  writeRoots: ['src/'],
  forbiddenFlags: [],
};

const tempDirs = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runDirOf(root) {
  return `${root}-run`;
}

function envFor(root) {
  return { ...process.env, AMBROSIO_RUN_DIR: runDirOf(root) };
}

function writeRunDir(root, policy) {
  const runDir = runDirOf(root);
  tempDirs.push(runDir);
  mkdirSync(join(runDir, 'steps', 'step-1'), { recursive: true });
  mkdirSync(join(runDir, 'logs'), { recursive: true });
  writeFileSync(join(runDir, 'current-step'), 'step-1\n');
  writeFileSync(join(runDir, 'steps', 'step-1', 'tool-policy.json'), JSON.stringify(policy));
  return runDir;
}

function makeRoot(policy = basePolicy) {
  const root = mkdtempSync(join(tmpdir(), 'amb-hooks-mcp-'));
  tempDirs.push(root);
  writeRunDir(root, policy);
  return root;
}

function lastLogLine(root) {
  const log = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8').trim();
  return JSON.parse(log.split('\n').at(-1));
}

describe('before-mcp-execution', () => {
  it('allows allowlisted read tool and denies write tool on same server', async () => {
    const root = makeRoot();
    const allowed = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({
        mcp_server_name: 'plugin-github-github',
        tool_name: 'pull_request_read',
        tool_input: '{}',
      }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(allowed.exitCode).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({ permission: 'allow' });
    expect({ decision: lastLogLine(root).decision, reason: lastLogLine(root).reason }).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });

    const denied = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({
        mcp_server_name: 'plugin-github-github',
        tool_name: 'create_pull_request',
        tool_input: '{}',
      }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(denied.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(denied.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'external_write_denied',
    });
    expect({ decision: lastLogLine(root).decision, reason: lastLogLine(root).reason }).toEqual({
      decision: 'deny',
      reason: 'external_write_denied',
    });
  });

  it('denies empty allowlist and Slack write tools', async () => {
    const root = makeRoot({ ...basePolicy, mcp: { allow: [] } });
    const empty = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({
        mcp_server_name: 'glean',
        tool_name: 'search',
        tool_input: '{}',
      }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(empty.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect({ decision: lastLogLine(root).decision, reason: lastLogLine(root).reason }).toEqual({
      decision: 'deny',
      reason: 'not_on_allowlist',
    });

    const slackRoot = makeRoot({
      ...basePolicy,
      mcp: { allow: [{ server: 'plugin-slack-slack', tool: 'slack_send_message' }] },
    });
    const slack = await run({
      argv: ['--root', slackRoot],
      env: envFor(slackRoot),
      cwd: slackRoot,
      stdin: JSON.stringify({
        mcp_server_name: 'plugin-slack-slack',
        tool_name: 'slack_send_message',
        tool_input: '{}',
      }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(slack.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect({
      decision: lastLogLine(slackRoot).decision,
      reason: lastLogLine(slackRoot).reason,
    }).toEqual({ decision: 'deny', reason: 'external_write_denied' });
  });

  it('turns allow into deny when log append fails', async () => {
    const root = makeRoot();
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({
        mcp_server_name: 'plugin-github-github',
        tool_name: 'pull_request_read',
        tool_input: '{}',
      }),
      now: () => '2026-01-01T00:00:00.000Z',
      fs: {
        readFileSync,
        existsSync: () => true,
        mkdirSync,
        appendFileSync: () => {
          throw new Error('disk full');
        },
      },
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'Hook log unavailable',
    });
  });

  it('denies allowlisted GitHub and Slack write tools that push, submit or schedule', async () => {
    const writes = [
      { server: 'plugin-github-github', tool: 'push_files' },
      { server: 'plugin-github-github', tool: 'submit_pending_pull_request_review' },
      { server: 'plugin-slack-slack', tool: 'slack_schedule_message' },
    ];
    const root = makeRoot({ ...basePolicy, mcp: { allow: writes } });
    for (const { server, tool } of writes) {
      const result = await run({
        argv: ['--root', root],
        env: envFor(root),
        cwd: root,
        stdin: JSON.stringify({ mcp_server_name: server, tool_name: tool, tool_input: '{}' }),
        now: () => '2026-01-01T00:00:00.000Z',
      });
      expect(result.exitCode, tool).toBe(HOOK_DENY_EXIT_CODE);
      expect(JSON.parse(result.stdout), tool).toEqual({
        permission: 'deny',
        agent_message: 'external_write_denied',
      });
      expect(
        { decision: lastLogLine(root).decision, reason: lastLogLine(root).reason },
        tool,
      ).toEqual({ decision: 'deny', reason: 'external_write_denied' });
    }
  });

  it('logs a redacted deny line when the payload has no tool', async () => {
    const root = makeRoot();
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ mcp_server_name: 'plugin-github-github' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    const entry = lastLogLine(root);
    expect({ decision: entry.decision, reason: entry.reason, subject: entry.subject }).toEqual({
      decision: 'deny',
      reason: 'invalid_tool',
      subject: '[REDACTED]',
    });
  });

  it('spawns with non-zero exit on unparsable stdin', () => {
    const root = makeRoot();
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: '{bad',
      encoding: 'utf8',
    });
    expect(proc.status).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(proc.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'Hook failed closed',
    });
  });

  it('spawns and allows an allowlisted read tool from real stdin', () => {
    const root = makeRoot();
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: JSON.stringify({
        mcp_server_name: 'plugin-github-github',
        tool_name: 'pull_request_read',
        tool_input: '{}',
      }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    expect(JSON.parse(proc.stdout)).toEqual({ permission: 'allow' });
    expect({ decision: lastLogLine(root).decision, reason: lastLogLine(root).reason }).toEqual({
      decision: 'allow',
      reason: 'allowlisted',
    });
  });

  it('denies allowlisted MCP tools when tool_input contains secrets', async () => {
    const root = makeRoot();
    const key = `AKIA${'0123456789012345'}`;
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({
        mcp_server_name: 'plugin-github-github',
        tool_name: 'pull_request_read',
        tool_input: JSON.stringify({ accessKey: key }),
      }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'secret_detected',
    });
    const log = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
    expect(log.includes(key)).toBe(false);
    expect({ decision: lastLogLine(root).decision, reason: lastLogLine(root).reason }).toEqual({
      decision: 'deny',
      reason: 'secret_detected',
    });
  });
});

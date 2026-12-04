// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { OsWakeTimers, renderWakeUnits, type WakeUnits } from './os-wake-timers.js';
import type { ProcessResult, ProcessSpec } from './process.js';

const BASE_INPUT = {
  homeDir: '/home/tester',
  workspaceSlug: 'acme',
  executable: '/usr/local/bin/ambrosio',
  argv: ['dream', 'wake', '--workspace', 'acme'],
  hour: 3,
  minute: 5,
} as const;

const GOLDEN_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ambrosio.dream.acme</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/ambrosio</string>
    <string>dream</string>
    <string>wake</string>
    <string>--workspace</string>
    <string>acme</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>3</integer>
    <key>Minute</key>
    <integer>5</integer>
  </dict>
</dict>
</plist>
`;

const GOLDEN_SERVICE = `[Unit]
Description=Ambrosio Dream wake catch-up (acme)

[Service]
Type=oneshot
ExecStart="/usr/local/bin/ambrosio" "dream" "wake" "--workspace" "acme"
`;

const GOLDEN_TIMER = `[Unit]
Description=Ambrosio Dream wake timer (acme)

[Timer]
OnCalendar=*-*-* 03:05:00
Persistent=true
Unit=ambrosio-dream-acme.service

[Install]
WantedBy=timers.target
`;

function receiptFor(units: WakeUnits): ApprovalReceipt {
  return {
    approvalId: 'approval-1',
    payloadHash: units.payloadHash,
    consumedAt: '2026-01-15T12:00:00.000Z',
  };
}

function recorder(exitCode = 0): {
  runProcess: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  commands: string[][];
} {
  const commands: string[][] = [];
  return {
    commands,
    runProcess: (spec) => {
      commands.push([spec.command, ...spec.args]);
      return Promise.resolve(ok({ exitCode, stdout: '', stderr: '', durationMs: 1 }));
    },
  };
}

function unwrapUnits(input: Parameters<typeof renderWakeUnits>[0]): WakeUnits {
  const rendered = renderWakeUnits(input);
  if (!rendered.ok) {
    throw new Error('rendering failed');
  }
  return rendered.value;
}

describe('renderWakeUnits', () => {
  it('renders the macOS property list to the golden file', () => {
    const units = unwrapUnits({ ...BASE_INPUT, platform: 'darwin' });
    expect(units.files).toEqual([
      {
        path: '/home/tester/Library/LaunchAgents/com.ambrosio.dream.acme.plist',
        content: GOLDEN_PLIST,
      },
    ]);
  });

  it('renders the Linux service and persistent timer to the golden files', () => {
    const units = unwrapUnits({ ...BASE_INPUT, platform: 'linux' });
    expect(units.files).toEqual([
      {
        path: '/home/tester/.config/systemd/user/ambrosio-dream-acme.service',
        content: GOLDEN_SERVICE,
      },
      {
        path: '/home/tester/.config/systemd/user/ambrosio-dream-acme.timer',
        content: GOLDEN_TIMER,
      },
    ]);
    expect(units.files[1]?.content).toContain('Persistent=true');
  });

  it('escapes quotes and markup in every argument', () => {
    const argv = ['say "hi" & <go>', "it's", 'cost $5 100%', 'back\\slash'];
    const plist = unwrapUnits({ ...BASE_INPUT, platform: 'darwin', argv }).files[0]?.content ?? '';
    expect(plist).toContain('<string>say &quot;hi&quot; &amp; &lt;go&gt;</string>');
    expect(plist).toContain('<string>it&apos;s</string>');
    const service = unwrapUnits({ ...BASE_INPUT, platform: 'linux', argv }).files[0]?.content ?? '';
    expect(service).toContain('"say \\"hi\\" & <go>"');
    expect(service).toContain('"cost $$5 100%%"');
    expect(service).toContain('"back\\\\slash"');
  });

  it('produces a stable payload hash and rejects invalid input', () => {
    const first = unwrapUnits({ ...BASE_INPUT, platform: 'linux' });
    const second = unwrapUnits({ ...BASE_INPUT, platform: 'linux' });
    expect(first.payloadHash).toBe(second.payloadHash);
    expect(unwrapUnits({ ...BASE_INPUT, platform: 'linux', minute: 6 }).payloadHash).not.toBe(
      first.payloadHash,
    );
    expect(renderWakeUnits({ ...BASE_INPUT, platform: 'win32' })).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(renderWakeUnits({ ...BASE_INPUT, platform: 'linux', hour: 24 })).toMatchObject({
      ok: false,
    });
    expect(
      renderWakeUnits({ ...BASE_INPUT, platform: 'linux', workspaceSlug: '../x' }),
    ).toMatchObject({ ok: false });
    expect(renderWakeUnits({ ...BASE_INPUT, platform: 'linux', argv: ['a\nb'] })).toMatchObject({
      ok: false,
    });
    expect(
      renderWakeUnits({ ...BASE_INPUT, platform: 'linux', executable: 'relative' }),
    ).toMatchObject({ ok: false });
  });
});

describe('OsWakeTimers', () => {
  async function installTarget(platform: 'darwin' | 'linux') {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-wake-'));
    await mkdir(home, { recursive: true });
    const { runProcess, commands } = recorder();
    const timers = new OsWakeTimers({ platform, homeDir: home, uid: 501, runProcess });
    const units = unwrapUnits({ ...BASE_INPUT, homeDir: home, platform });
    return { home, timers, units, commands };
  }

  it('refuses to install without a matching write-outside approval', async () => {
    const { home, timers, units, commands } = await installTarget('linux');
    expect(await timers.installWakeUnits(units, undefined)).toMatchObject({
      ok: false,
      error: { code: 'approval_required' },
    });
    expect(
      await timers.installWakeUnits(units, { ...receiptFor(units), payloadHash: 'sha256:other' }),
    ).toMatchObject({ ok: false, error: { code: 'approval_invalid' } });
    expect(commands).toEqual([]);
    await expect(stat(path.join(home, '.config'))).rejects.toThrow();
  });

  it('writes Linux units with mode 0644 and enables the timer for the user', async () => {
    const { home, timers, units, commands } = await installTarget('linux');
    expect(await timers.installWakeUnits(units, receiptFor(units))).toEqual({
      ok: true,
      value: undefined,
    });
    const timerFile = path.join(home, '.config/systemd/user/ambrosio-dream-acme.timer');
    expect((await stat(timerFile)).mode & 0o777).toBe(0o644);
    expect(await readFile(timerFile, 'utf8')).toContain('Persistent=true');
    expect(commands).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'ambrosio-dream-acme.timer'],
    ]);
  });

  it('writes the macOS property list and bootstraps it in the user domain', async () => {
    const { home, timers, units, commands } = await installTarget('darwin');
    expect(await timers.installWakeUnits(units, receiptFor(units))).toEqual({
      ok: true,
      value: undefined,
    });
    const plist = path.join(home, 'Library/LaunchAgents/com.ambrosio.dream.acme.plist');
    expect((await stat(plist)).mode & 0o777).toBe(0o644);
    expect(commands).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.ambrosio.dream.acme'],
      ['launchctl', 'bootstrap', 'gui/501', plist],
    ]);
  });

  it('reports a service manager failure', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-wake-fail-'));
    const { runProcess } = recorder(1);
    const timers = new OsWakeTimers({ platform: 'linux', homeDir: home, uid: 1000, runProcess });
    const units = unwrapUnits({ ...BASE_INPUT, homeDir: home, platform: 'linux' });
    expect(await timers.installWakeUnits(units, receiptFor(units))).toMatchObject({
      ok: false,
      error: { code: 'external_failed' },
    });
  });

  it('removes the units, tolerates missing ones, and reports status', async () => {
    const { home, timers, units, commands } = await installTarget('linux');
    await timers.installWakeUnits(units, receiptFor(units));
    commands.length = 0;
    expect(await timers.status('acme')).toEqual({
      ok: true,
      value: { installed: true, active: true },
    });
    expect(await timers.uninstallWakeUnits('acme')).toEqual({ ok: true, value: undefined });
    expect(commands.slice(1)).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'ambrosio-dream-acme.timer'],
      ['systemctl', '--user', 'daemon-reload'],
    ]);
    await expect(
      stat(path.join(home, '.config/systemd/user/ambrosio-dream-acme.timer')),
    ).rejects.toThrow();
    expect(await timers.uninstallWakeUnits('acme')).toEqual({ ok: true, value: undefined });
    expect((await timers.status('acme')).ok && (await timers.status('acme'))).toMatchObject({
      value: { installed: false },
    });
  });

  it('reports unsupported platforms', async () => {
    const { runProcess, commands } = recorder();
    const timers = new OsWakeTimers({
      platform: 'win32',
      homeDir: os.tmpdir(),
      uid: 0,
      runProcess,
    });
    expect(await timers.status('acme')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(await timers.uninstallWakeUnits('acme')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(commands).toEqual([]);
  });
});

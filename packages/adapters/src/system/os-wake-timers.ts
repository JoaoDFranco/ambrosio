// SPDX-License-Identifier: Apache-2.0
// User-level launchd and systemd units that run the Dream wake catch-up after a missed window. The
// units only start the catch-up command; the lease and all Dream state live in the server.

import { lstat, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import { WORKSPACE_SLUG_PATTERN } from '@ambrosio/schemas';

import { writeFileAtomic } from '../fs/atomic.js';

import type { ProcessResult, ProcessSpec } from './process.js';

/** Unit files are not secret and the service managers read them as the user. */
const UNIT_FILE_MODE = 0o644;
const UNIT_DIR_MODE = 0o755;
const SLUG_PATTERN = new RegExp(WORKSPACE_SLUG_PATTERN);

export type WakePlatform = 'darwin' | 'linux';

export type WakeUnitFile = {
  readonly path: string;
  readonly content: string;
};

export type RenderWakeUnitsInput = {
  readonly platform: string;
  readonly homeDir: string;
  readonly workspaceSlug: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly hour: number;
  readonly minute: number;
};

export type WakeUnits = {
  readonly platform: WakePlatform;
  readonly workspaceSlug: string;
  readonly files: readonly WakeUnitFile[];
  /** Hash of the rendered files; the outside-workspace write approval is bound to it. */
  readonly payloadHash: string;
};

export type WakeTimerStatus = {
  readonly installed: boolean;
  readonly active: boolean;
};

export type OsWakeTimersDeps = {
  readonly platform: string;
  readonly homeDir: string;
  readonly uid: number;
  readonly runProcess: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function systemdQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$');
  return `"${escaped}"`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function launchdLabel(slug: string): string {
  return `com.ambrosio.dream.${slug}`;
}

function systemdUnitBase(slug: string): string {
  return `ambrosio-dream-${slug}`;
}

function plistPath(homeDir: string, slug: string): string {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${launchdLabel(slug)}.plist`);
}

function systemdPath(homeDir: string, slug: string, suffix: 'service' | 'timer'): string {
  return path.join(homeDir, '.config', 'systemd', 'user', `${systemdUnitBase(slug)}.${suffix}`);
}

function isWakePlatform(platform: string): platform is WakePlatform {
  return platform === 'darwin' || platform === 'linux';
}

function hasControlCharacters(value: string): boolean {
  return /[\0\r\n]/.test(value);
}

/** Renders the unit files for one workspace; nothing is written. */
export function renderWakeUnits(input: RenderWakeUnitsInput): Result<WakeUnits> {
  if (!isWakePlatform(input.platform)) {
    return err(appError('unsupported', 'Wake timers exist only for macOS and Linux'));
  }
  if (!SLUG_PATTERN.test(input.workspaceSlug)) {
    return err(appError('validation_failed', 'Workspace slug is not valid for a unit name'));
  }
  if (!path.isAbsolute(input.homeDir) || !path.isAbsolute(input.executable)) {
    return err(
      appError('validation_failed', 'Home directory and executable must be absolute paths'),
    );
  }
  if (!Number.isInteger(input.hour) || input.hour < 0 || input.hour > 23) {
    return err(appError('validation_failed', 'Hour must be an integer from 0 to 23'));
  }
  if (!Number.isInteger(input.minute) || input.minute < 0 || input.minute > 59) {
    return err(appError('validation_failed', 'Minute must be an integer from 0 to 59'));
  }
  const command = [input.executable, ...input.argv];
  if (command.some(hasControlCharacters)) {
    return err(appError('validation_failed', 'Command arguments must not contain line breaks'));
  }
  const slug = input.workspaceSlug;
  const files: WakeUnitFile[] =
    input.platform === 'darwin'
      ? [{ path: plistPath(input.homeDir, slug), content: renderPlist(slug, command, input) }]
      : [
          {
            path: systemdPath(input.homeDir, slug, 'service'),
            content: renderSystemdService(slug, command),
          },
          {
            path: systemdPath(input.homeDir, slug, 'timer'),
            content: renderSystemdTimer(slug, input),
          },
        ];
  return ok({
    platform: input.platform,
    workspaceSlug: slug,
    files,
    payloadHash: hashPayload(files),
  });
}

function renderPlist(
  slug: string,
  command: readonly string[],
  time: { readonly hour: number; readonly minute: number },
): string {
  const args = command.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(launchdLabel(slug))}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    args,
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    `    <integer>${time.hour}</integer>`,
    '    <key>Minute</key>',
    `    <integer>${time.minute}</integer>`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function renderSystemdService(slug: string, command: readonly string[]): string {
  return [
    '[Unit]',
    `Description=Ambrosio Dream wake catch-up (${slug})`,
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${command.map(systemdQuote).join(' ')}`,
    '',
  ].join('\n');
}

function renderSystemdTimer(
  slug: string,
  time: { readonly hour: number; readonly minute: number },
): string {
  return [
    '[Unit]',
    `Description=Ambrosio Dream wake timer (${slug})`,
    '',
    '[Timer]',
    `OnCalendar=*-*-* ${pad(time.hour)}:${pad(time.minute)}:00`,
    'Persistent=true',
    `Unit=${systemdUnitBase(slug)}.service`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

function expectedUnitPaths(
  homeDir: string,
  slug: string,
  platform: WakePlatform,
): ReadonlySet<string> {
  if (platform === 'darwin') {
    return new Set([plistPath(homeDir, slug)]);
  }
  return new Set([
    systemdPath(homeDir, slug, 'service'),
    systemdPath(homeDir, slug, 'timer'),
  ]);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Installs, removes and inspects the user-level wake units of one platform. */
export class OsWakeTimers {
  readonly #deps: OsWakeTimersDeps;

  constructor(deps: OsWakeTimersDeps) {
    this.#deps = deps;
  }

  /** Writes the unit files and enables them; needs the consumed outside-workspace write approval. */
  async installWakeUnits(
    units: WakeUnits,
    receipt: ApprovalReceipt | undefined,
  ): Promise<Result<void>> {
    if (receipt === undefined) {
      return err(
        appError('approval_required', 'Installing wake units needs a write-outside approval'),
      );
    }
    const bound = hashPayload(units.files);
    if (receipt.payloadHash !== bound) {
      return err(appError('approval_invalid', 'Approval does not match the rendered wake units'));
    }
    if (units.platform !== this.#deps.platform) {
      return err(appError('unsupported', 'Wake units were rendered for another platform'));
    }
    const allowed = expectedUnitPaths(this.#deps.homeDir, units.workspaceSlug, units.platform);
    for (const file of units.files) {
      if (!allowed.has(file.path)) {
        return err(appError('forbidden', 'Wake unit path is outside the expected layout'));
      }
      try {
        await mkdir(path.dirname(file.path), { recursive: true, mode: UNIT_DIR_MODE });
      } catch (cause) {
        return err(
          appError('unavailable', 'Could not create the unit directory', undefined, cause),
        );
      }
      const written = await writeFileAtomic(file.path, file.content, { mode: UNIT_FILE_MODE });
      if (!written.ok) {
        return written;
      }
    }
    if (units.platform === 'darwin') {
      const plist = units.files[0];
      if (plist === undefined) {
        return err(appError('validation_failed', 'Rendered units hold no property list'));
      }
      await this.#run([
        'launchctl',
        'bootout',
        `gui/${this.#deps.uid}/${launchdLabel(units.workspaceSlug)}`,
      ]);
      return this.#run(['launchctl', 'bootstrap', `gui/${this.#deps.uid}`, plist.path]);
    }
    const timer = units.files.find((file) => file.path.endsWith('.timer'));
    if (timer === undefined) {
      return err(appError('validation_failed', 'Rendered units hold no timer'));
    }
    const reloaded = await this.#run(['systemctl', '--user', 'daemon-reload']);
    if (!reloaded.ok) {
      return reloaded;
    }
    return this.#run(['systemctl', '--user', 'enable', '--now', path.basename(timer.path)]);
  }

  /** Disables the timer and removes the unit files; a missing unit is not an error. */
  async uninstallWakeUnits(workspaceSlug: string): Promise<Result<void>> {
    const platform = this.#platform();
    if (!platform.ok) {
      return platform;
    }
    if (!SLUG_PATTERN.test(workspaceSlug)) {
      return err(appError('validation_failed', 'Workspace slug is not valid for a unit name'));
    }
    const homeDir = this.#deps.homeDir;
    let files: string[];
    if (platform.value === 'darwin') {
      await this.#run([
        'launchctl',
        'bootout',
        `gui/${this.#deps.uid}/${launchdLabel(workspaceSlug)}`,
      ]);
      files = [plistPath(homeDir, workspaceSlug)];
    } else {
      await this.#run([
        'systemctl',
        '--user',
        'disable',
        '--now',
        `${systemdUnitBase(workspaceSlug)}.timer`,
      ]);
      files = [
        systemdPath(homeDir, workspaceSlug, 'timer'),
        systemdPath(homeDir, workspaceSlug, 'service'),
      ];
    }
    for (const file of files) {
      try {
        await unlink(file);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
          return err(appError('unavailable', 'Could not remove a unit file', undefined, cause));
        }
      }
    }
    if (platform.value === 'linux') {
      return this.#run(['systemctl', '--user', 'daemon-reload']);
    }
    return ok(undefined);
  }

  async status(workspaceSlug: string): Promise<Result<WakeTimerStatus>> {
    const platform = this.#platform();
    if (!platform.ok) {
      return platform;
    }
    if (!SLUG_PATTERN.test(workspaceSlug)) {
      return err(appError('validation_failed', 'Workspace slug is not valid for a unit name'));
    }
    const homeDir = this.#deps.homeDir;
    if (platform.value === 'darwin') {
      const installed = await fileExists(plistPath(homeDir, workspaceSlug));
      const active = await this.#succeeds([
        'launchctl',
        'print',
        `gui/${this.#deps.uid}/${launchdLabel(workspaceSlug)}`,
      ]);
      return ok({ installed, active });
    }
    const installed = await fileExists(systemdPath(homeDir, workspaceSlug, 'timer'));
    const active = await this.#succeeds([
      'systemctl',
      '--user',
      'is-active',
      '--quiet',
      `${systemdUnitBase(workspaceSlug)}.timer`,
    ]);
    return ok({ installed, active });
  }

  #platform(): Result<WakePlatform> {
    if (!isWakePlatform(this.#deps.platform)) {
      return err(appError('unsupported', 'Wake timers exist only for macOS and Linux'));
    }
    return ok(this.#deps.platform);
  }

  async #succeeds(command: readonly string[]): Promise<boolean> {
    const result = await this.#run(command);
    return result.ok;
  }

  async #run(command: readonly string[]): Promise<Result<void>> {
    const [executable, ...args] = command;
    if (executable === undefined) {
      return err(appError('validation_failed', 'Command must not be empty'));
    }
    const result = await this.#deps.runProcess({
      command: executable,
      args,
      cwd: this.#deps.homeDir,
    });
    if (!result.ok) {
      return result;
    }
    if (result.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'The service manager rejected the request', {
          exitCode: result.value.exitCode,
        }),
      );
    }
    return ok(undefined);
  }
}

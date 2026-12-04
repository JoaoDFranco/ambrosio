// SPDX-License-Identifier: Apache-2.0
// Loopback-only transport guard and the host-wide admission monitor for local model runtimes.

import { lstat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type { Classification, HardwareTier } from '@ambrosio/schemas';

import { runProcess } from '../system/process.js';

/** A local runtime may think for two minutes on a large prompt; longer means the runtime is stuck. */
export const LOCAL_MODEL_REQUEST_TIMEOUT_MS = 120_000;

/** Eight mebibytes bounds a completion plus metadata; a larger body is a runaway runtime. */
export const LOCAL_MODEL_MAX_RESPONSE_BYTES = 8_388_608;

/** Two slots per machine: one shared by batch jobs and one kept free for interactive L1 work. */
export const LOCAL_MODEL_SLOTS = 2;

/** A queued job gives up after half a minute; the job layer retries on its next run. */
export const LOCAL_MODEL_ADMISSION_WAIT_MS = 30_000;

/** A model untouched for ten minutes is unloaded so its memory returns to the machine. */
export const LOCAL_MODEL_IDLE_UNLOAD_MS = 600_000;

/** A lease that outlives its request timeout by this margin is assumed leaked and reclaimed. */
export const LOCAL_MODEL_LEASE_GRACE_MS = 5_000;

const BYTES_PER_GIB = 1_073_741_824;

export type LoopbackEndpoint =
  | { readonly kind: 'tcp'; readonly host: '127.0.0.1' | '::1'; readonly port: number }
  | { readonly kind: 'unix'; readonly socketPath: string };

export type LoopbackLocation = {
  readonly endpoint: LoopbackEndpoint;
  /** Path prefix of a base URL, without a trailing slash; empty for a bare endpoint. */
  readonly basePath: string;
};

function nonLoopback(message: string): Result<never> {
  return err(appError('forbidden', message, { reason: 'non_loopback_endpoint' }));
}

const TCP_LOCATOR = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})((?:\/[A-Za-z0-9._~\-/]*)?)$/;

function parseTcp(locator: string, allowPath: boolean): Result<LoopbackLocation> {
  const match = TCP_LOCATOR.exec(locator);
  if (match === null) {
    return nonLoopback('Local runtime locator must be a literal loopback address');
  }
  const hostText = match[1];
  const portText = match[2];
  const pathText = match[3] ?? '';
  if (hostText === undefined || portText === undefined) {
    return nonLoopback('Local runtime locator must be a literal loopback address');
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return nonLoopback('Local runtime port is out of range');
  }
  if (!allowPath && pathText !== '' && pathText !== '/') {
    return nonLoopback('Local runtime locator must not carry a path');
  }
  const host = hostText === '127.0.0.1' ? '127.0.0.1' : '::1';
  const basePath = pathText.replace(/\/+$/, '');
  return ok({ endpoint: { kind: 'tcp', host, port }, basePath });
}

function parseUnix(locator: string): Result<LoopbackLocation> {
  const socketPath = locator.slice('unix://'.length);
  if (
    !socketPath.startsWith('/') ||
    socketPath.includes('\0') ||
    socketPath.includes('?') ||
    socketPath.includes('#') ||
    socketPath.split('/').includes('..')
  ) {
    return nonLoopback('Unix socket locator must be an absolute path');
  }
  return ok({ endpoint: { kind: 'unix', socketPath }, basePath: '' });
}

/** Accepts a literal loopback base URL (optionally with a path prefix) or a unix socket locator. */
export function parseLoopbackBaseUrl(locator: string): Result<LoopbackLocation> {
  if (locator.startsWith('unix://')) {
    return parseUnix(locator);
  }
  return parseTcp(locator, true);
}

/**
 * Accepts only `http://127.0.0.1:<port>`, `http://[::1]:<port>` and `unix:///absolute/path.sock`.
 * Hostnames are refused, `localhost` included, because a name can be re-resolved to another address.
 */
export function parseLoopbackLocator(locator: string): Result<LoopbackEndpoint> {
  const parsed = locator.startsWith('unix://') ? parseUnix(locator) : parseTcp(locator, false);
  if (!parsed.ok) {
    return parsed;
  }
  return ok(parsed.value.endpoint);
}

/** True when the URL points at a literal loopback IP; hostnames never qualify. */
export function isLoopbackBaseUrl(url: string): boolean {
  return parseLoopbackBaseUrl(url).ok;
}

export type FsStat = {
  readonly isSocket: boolean;
  readonly isSymbolicLink: boolean;
  readonly isDirectory: boolean;
  readonly mode: number;
  readonly uid: number;
};

export type FsProbe = {
  lstat(target: string): Promise<Result<FsStat>>;
  currentUid(): number;
};

export function createNodeFsProbe(): FsProbe {
  return {
    async lstat(target: string): Promise<Result<FsStat>> {
      try {
        const stats = await lstat(target);
        return ok({
          isSocket: stats.isSocket(),
          isSymbolicLink: stats.isSymbolicLink(),
          isDirectory: stats.isDirectory(),
          mode: stats.mode,
          uid: stats.uid,
        });
      } catch {
        return err(
          appError('unavailable', 'Unix socket path cannot be inspected', {
            reason: 'socket_unavailable',
          }),
        );
      }
    },
    currentUid(): number {
      return process.getuid?.() ?? -1;
    },
  };
}

/** The socket must be a real socket inside a directory only the current user can enter. */
export async function verifyUnixSocket(
  socketPath: string,
  fsProbe: FsProbe,
): Promise<Result<void>> {
  if (!path.isAbsolute(socketPath)) {
    return nonLoopback('Unix socket path must be absolute');
  }
  const socket = await fsProbe.lstat(socketPath);
  if (!socket.ok) {
    return socket;
  }
  if (socket.value.isSymbolicLink || !socket.value.isSocket) {
    return nonLoopback('Unix socket path must be a socket and not a symbolic link');
  }
  const parent = await fsProbe.lstat(path.dirname(socketPath));
  if (!parent.ok) {
    return parent;
  }
  const modeBits = parent.value.mode & 0o777;
  if (
    parent.value.isSymbolicLink ||
    !parent.value.isDirectory ||
    modeBits !== 0o700 ||
    parent.value.uid !== fsProbe.currentUid()
  ) {
    return nonLoopback('Unix socket directory must be mode 0700 and owned by the current user');
  }
  return ok(undefined);
}

export type GuardPayload = {
  readonly classification: Classification;
  readonly storageScope: 'brain' | 'external_sidecar' | 'ephemeral';
};

export interface LoopbackGuard {
  check(locator: string, payload: GuardPayload): Promise<Result<LoopbackLocation>>;
}

const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const;

function proxyPresent(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (
      PROXY_VARIABLES.some((name) => name === upper) &&
      value !== undefined &&
      value.trim() !== ''
    ) {
      return true;
    }
  }
  return false;
}

/** The guard runs before every request: the environment and the socket can change between calls. */
export function createLoopbackGuard(deps: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fsProbe: FsProbe;
}): LoopbackGuard {
  return {
    async check(locator: string, payload: GuardPayload): Promise<Result<LoopbackLocation>> {
      const parsed = parseLoopbackBaseUrl(locator);
      if (!parsed.ok) {
        return parsed;
      }
      const sensitive =
        payload.classification === 'confidential' ||
        payload.classification === 'restricted' ||
        payload.storageScope === 'external_sidecar';
      if (sensitive && proxyPresent(deps.env)) {
        return err(
          appError(
            'forbidden',
            'A proxy variable is set, so sensitive payloads stay off the wire',
            {
              reason: 'proxy_env_present',
            },
          ),
        );
      }
      if (parsed.value.endpoint.kind === 'unix') {
        const verified = await verifyUnixSocket(parsed.value.endpoint.socketPath, deps.fsProbe);
        if (!verified.ok) {
          return verified;
        }
      }
      return parsed;
    },
  };
}

export type LoopbackRequest = {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
};

export type LoopbackResponse = {
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
};

/** Injectable transport: production uses {@link loopbackRequest}; tests substitute a fake. */
export type LoopbackTransport = (
  endpoint: LoopbackEndpoint,
  req: LoopbackRequest,
) => Promise<Result<LoopbackResponse>>;

function flattenHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      flat[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      flat[key.toLowerCase()] = value.join(', ');
    }
  }
  return flat;
}

function retryAfterSeconds(headers: Readonly<Record<string, string>>): number | undefined {
  const raw = headers['retry-after'];
  if (raw === undefined) {
    return undefined;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

/**
 * One request over `node:http` with a literal IP (or a socket path), `agent: false`, no custom
 * lookup and no redirect following. Global `fetch` is avoided because it can honour proxy settings.
 */
export function loopbackRequest(
  endpoint: LoopbackEndpoint,
  req: LoopbackRequest,
): Promise<Result<LoopbackResponse>> {
  const timeoutMs = req.timeoutMs ?? LOCAL_MODEL_REQUEST_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Result<LoopbackResponse>): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const body = req.body === undefined ? undefined : Buffer.from(req.body, 'utf8');
    const headers: Record<string, string | number> = { ...(req.headers ?? {}) };
    if (body !== undefined) {
      headers['content-length'] = body.length;
    }
    const target =
      endpoint.kind === 'unix'
        ? { socketPath: endpoint.socketPath }
        : { host: endpoint.host, port: endpoint.port };
    const outgoing = httpRequest(
      { ...target, method: req.method, path: req.path, headers, agent: false },
      (response) => {
        const status = response.statusCode ?? 0;
        const responseHeaders = flattenHeaders(response.headers);
        if (status >= 300 && status < 400) {
          response.resume();
          finish(
            err(
              appError('forbidden', 'Local runtime attempted a redirect', {
                reason: 'redirect_refused',
              }),
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > LOCAL_MODEL_MAX_RESPONSE_BYTES) {
            outgoing.destroy();
            finish(
              err(
                appError('external_failed', 'Local runtime response exceeded the size cap', {
                  reason: 'response_too_large',
                }),
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            const retry = retryAfterSeconds(responseHeaders);
            finish(
              err(
                appError('external_failed', 'Local runtime returned a failure status', {
                  status,
                  ...(retry === undefined ? {} : { retryAfterSeconds: retry }),
                }),
              ),
            );
            return;
          }
          finish(ok({ status, body: text, headers: responseHeaders }));
        });
        response.on('error', () => {
          finish(err(appError('external_failed', 'Local runtime response failed')));
        });
      },
    );
    outgoing.setTimeout(timeoutMs, () => {
      outgoing.destroy();
      finish(err(appError('timeout', 'Local runtime request timed out')));
    });
    outgoing.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT') {
        finish(err(appError('unavailable', 'Local runtime refused the connection')));
        return;
      }
      finish(err(appError('external_failed', 'Local runtime request failed')));
    });
    if (body !== undefined) {
      outgoing.write(body);
    }
    outgoing.end();
  });
}

export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';
export type PowerState = 'ac' | 'battery' | 'unknown';

export type RuntimeProbe = {
  readonly totalMemoryBytes: number;
  readonly freeMemoryBytes: number;
  readonly gpuMemoryBytes: number | null;
  readonly thermal: ThermalState;
  readonly power: PowerState;
};

export type RuntimeProbes = {
  probe(): Promise<RuntimeProbe>;
};

export type AdmissionLane = 'interactive' | 'gate' | 'background';

export type AdmissionJob = {
  readonly tier: 'L1' | 'L2';
  readonly lane: AdmissionLane;
  readonly hardwareTier: HardwareTier;
  readonly signal: AbortSignal;
};

export type AdmissionLease = { release(): void };

export type IdleModel = { readonly runtime: string; readonly modelId: string };

export interface LocalRuntimeMonitor {
  probe(): Promise<RuntimeProbe>;
  admit(job: AdmissionJob): Promise<Result<AdmissionLease>>;
  markUsed(runtime: string, modelId: string): void;
  /** Returns, and forgets, every model idle for the unload threshold; the caller unloads them. */
  sweepIdle(now: Date): readonly IdleModel[];
}

export type MonitorTimers = {
  setTimeout(task: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type LocalRuntimeMonitorDeps = {
  readonly clock: Clock;
  readonly probes: RuntimeProbes;
  readonly logger: {
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  readonly minimumMemoryGbFor: (tier: HardwareTier) => number;
  readonly timers?: MonitorTimers;
};

const LANE_RANK: Readonly<Record<AdmissionLane, number>> = {
  interactive: 0,
  gate: 1,
  background: 2,
};

type Waiter = {
  readonly job: AdmissionJob;
  readonly seq: number;
  readonly resolve: (result: Result<AdmissionLease>) => void;
  timer: unknown;
  onAbort: () => void;
};

function admissionError(
  code: 'unavailable' | 'cancelled',
  reason: string,
  message: string,
): Result<never> {
  return err(appError(code, message, { reason }));
}

function isBatchL2(job: AdmissionJob): boolean {
  return job.lane === 'background' || (job.lane === 'gate' && job.tier === 'L2');
}

/** One monitor per host: slots, memory and thermal state belong to the machine, not a workspace. */
export function createLocalRuntimeMonitor(deps: LocalRuntimeMonitorDeps): LocalRuntimeMonitor {
  const timers: MonitorTimers = deps.timers ?? {
    setTimeout: (task, delayMs) => {
      const handle = setTimeout(task, delayMs);
      handle.unref();
      return handle;
    },
    clearTimeout: (handle) => {
      clearTimeout(handle as NodeJS.Timeout);
    },
  };
  const lastUsed = new Map<string, { runtime: string; modelId: string; atMs: number }>();
  const waiters: Waiter[] = [];
  let capacity = LOCAL_MODEL_SLOTS;
  let activeTotal = 0;
  let activeShared = 0;
  let nextSeq = 0;

  const canStart = (job: AdmissionJob): boolean => {
    if (activeTotal >= capacity) {
      return false;
    }
    if (job.lane === 'interactive' && job.tier === 'L1') {
      return true;
    }
    const sharedLimit = Math.max(1, capacity - 1);
    return activeShared < sharedLimit;
  };

  const takeSlot = (job: AdmissionJob): AdmissionLease => {
    const reservedForInteractive = job.lane === 'interactive' && job.tier === 'L1';
    const countsAsShared = !reservedForInteractive;
    activeTotal += 1;
    if (countsAsShared) {
      activeShared += 1;
    }
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      timers.clearTimeout(reclaimTimer);
      activeTotal -= 1;
      if (countsAsShared) {
        activeShared -= 1;
      }
      drain();
    };
    const reclaimTimer = timers.setTimeout(() => {
      if (!released) {
        deps.logger.warn('lease_reclaimed', { lane: job.lane, tier: job.tier });
        release();
      }
    }, LOCAL_MODEL_REQUEST_TIMEOUT_MS + LOCAL_MODEL_LEASE_GRACE_MS);
    return { release };
  };

  function drain(): void {
    const ordered = [...waiters].sort(
      (a, b) => LANE_RANK[a.job.lane] - LANE_RANK[b.job.lane] || a.seq - b.seq,
    );
    for (const waiter of ordered) {
      if (!canStart(waiter.job)) {
        continue;
      }
      waiters.splice(waiters.indexOf(waiter), 1);
      timers.clearTimeout(waiter.timer);
      waiter.job.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(ok(takeSlot(waiter.job)));
    }
  }

  const wait = (job: AdmissionJob): Promise<Result<AdmissionLease>> =>
    new Promise((resolve) => {
      const waiter: Waiter = {
        job,
        seq: nextSeq,
        resolve,
        timer: undefined,
        onAbort: () => undefined,
      };
      nextSeq += 1;
      const leave = (result: Result<AdmissionLease>): void => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
        timers.clearTimeout(waiter.timer);
        job.signal.removeEventListener('abort', waiter.onAbort);
        resolve(result);
        drain();
      };
      waiter.onAbort = () => {
        leave(admissionError('cancelled', 'cancelled', 'Admission was cancelled'));
      };
      waiter.timer = timers.setTimeout(() => {
        leave(
          admissionError('unavailable', 'slots_full', 'No local model slot became free in time'),
        );
      }, LOCAL_MODEL_ADMISSION_WAIT_MS);
      job.signal.addEventListener('abort', waiter.onAbort, { once: true });
      waiters.push(waiter);
    });

  return {
    probe: () => deps.probes.probe(),

    async admit(job: AdmissionJob): Promise<Result<AdmissionLease>> {
      if (job.signal.aborted) {
        return admissionError('cancelled', 'cancelled', 'Admission was cancelled');
      }
      let probe: RuntimeProbe;
      try {
        probe = await deps.probes.probe();
      } catch {
        return admissionError('unavailable', 'probe_failed', 'Local runtime probe failed');
      }
      if (probe.thermal === 'critical' && isBatchL2(job)) {
        return admissionError(
          'unavailable',
          'thermal_critical',
          'The machine is too hot for batch local model work',
        );
      }
      if (probe.power === 'battery' && isBatchL2(job)) {
        return admissionError(
          'unavailable',
          'on_battery_background_paused',
          'Batch local model work is paused on battery power',
        );
      }
      const neededBytes = deps.minimumMemoryGbFor(job.hardwareTier) * BYTES_PER_GIB;
      if (probe.freeMemoryBytes <= neededBytes) {
        return admissionError(
          'unavailable',
          'insufficient_memory',
          'Not enough free memory for this local model',
        );
      }
      capacity = probe.thermal === 'serious' || probe.thermal === 'unknown' ? 1 : LOCAL_MODEL_SLOTS;
      if (waiters.length === 0 && canStart(job)) {
        return ok(takeSlot(job));
      }
      const queued = wait(job);
      drain();
      return queued;
    },

    markUsed(runtime: string, modelId: string): void {
      lastUsed.set(`${runtime}\u0000${modelId}`, {
        runtime,
        modelId,
        atMs: deps.clock.now().getTime(),
      });
    },

    sweepIdle(now: Date): readonly IdleModel[] {
      const idle: IdleModel[] = [];
      for (const [key, entry] of lastUsed) {
        if (now.getTime() - entry.atMs >= LOCAL_MODEL_IDLE_UNLOAD_MS) {
          idle.push({ runtime: entry.runtime, modelId: entry.modelId });
          lastUsed.delete(key);
        }
      }
      return idle;
    },
  };
}

export type SystemProbeDeps = {
  readonly platform: string;
  readonly totalMemoryBytes: () => number;
  readonly freeMemoryBytes: () => number;
  readonly runCommand: (argv: readonly string[]) => Promise<Result<string>>;
  /** Returns the contents of every file that matches a one-star directory glob. */
  readonly readGlob: (pattern: string) => Promise<readonly string[]>;
};

/** Maps `pmset -g therm` output to a thermal state; unrecognised output reads as `unknown`. */
export function parseMacThermal(output: string): ThermalState {
  // SPIKE(POC-61): the pmset thermal and battery output formats are unverified on current macOS releases
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(output);
  if (limit?.[1] !== undefined) {
    const percent = Number(limit[1]);
    if (percent >= 100) return 'nominal';
    if (percent >= 70) return 'fair';
    if (percent >= 40) return 'serious';
    return 'critical';
  }
  if (/No thermal warning level has been recorded/i.test(output)) {
    return 'nominal';
  }
  return 'unknown';
}

export function parseMacPower(output: string): PowerState {
  if (/Now drawing from 'AC Power'/i.test(output)) return 'ac';
  if (/Now drawing from 'Battery Power'/i.test(output)) return 'battery';
  return 'unknown';
}

function linuxThermal(readings: readonly string[]): ThermalState {
  const celsius = readings
    .map((text) => Number(text.trim()) / 1000)
    .filter((value) => Number.isFinite(value));
  if (celsius.length === 0) return 'unknown';
  const hottest = Math.max(...celsius);
  if (hottest >= 95) return 'critical';
  if (hottest >= 85) return 'serious';
  if (hottest >= 75) return 'fair';
  return 'nominal';
}

function linuxPower(readings: readonly string[]): PowerState {
  if (readings.length === 0) return 'unknown';
  return readings.some((text) => text.trim() === '1') ? 'ac' : 'battery';
}

/** Production probes: `node:os` memory plus `pmset` on macOS or `/sys` on Linux. */
export function createSystemRuntimeProbes(deps: SystemProbeDeps): RuntimeProbes {
  return {
    async probe(): Promise<RuntimeProbe> {
      let thermal: ThermalState = 'unknown';
      let power: PowerState = 'unknown';
      if (deps.platform === 'darwin') {
        const therm = await deps.runCommand(['pmset', '-g', 'therm']);
        if (therm.ok) thermal = parseMacThermal(therm.value);
        const batt = await deps.runCommand(['pmset', '-g', 'batt']);
        if (batt.ok) power = parseMacPower(batt.value);
      } else if (deps.platform === 'linux') {
        thermal = linuxThermal(await deps.readGlob('/sys/class/thermal/thermal_zone*/temp'));
        power = linuxPower(await deps.readGlob('/sys/class/power_supply/*/online'));
      }
      return {
        totalMemoryBytes: deps.totalMemoryBytes(),
        freeMemoryBytes: deps.freeMemoryBytes(),
        gpuMemoryBytes: null,
        thermal,
        power,
      };
    },
  };
}

/** Dependencies for {@link createSystemRuntimeProbes} backed by the real machine. */
export function createNodeSystemProbeDeps(readGlob: SystemProbeDeps['readGlob']): SystemProbeDeps {
  return {
    platform: process.platform,
    totalMemoryBytes: () => os.totalmem(),
    freeMemoryBytes: () => os.freemem(),
    runCommand: async (argv): Promise<Result<string>> => {
      const [command, ...args] = argv;
      if (command === undefined) {
        return err(appError('validation_failed', 'A command is required'));
      }
      const result = await runProcess({ command, args, cwd: '/', timeoutMs: 5_000 });
      return result.ok ? ok(result.value.stdout) : result;
    },
    readGlob,
  };
}

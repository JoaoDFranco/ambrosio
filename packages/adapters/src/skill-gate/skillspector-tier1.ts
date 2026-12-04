// SPDX-License-Identifier: Apache-2.0
// First scan tier: runs the deterministic rule catalogue over prose, manifests and bundled
// scripts, optionally adds external scanners, and reports SARIF 2.1.0. Offline and time-boxed.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Tier1Scanner } from '@ambrosio/app-blueprints';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { resolveInside } from '../fs/safe-path.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

import {
  MAX_HITS_PER_RULE,
  SKILLSPECTOR_RULES,
  type RuleSeverity,
  type ScanFile,
  type ScanFileKind,
  type ScanManifest,
} from './skillspector-rules-68.js';

export const TIER1_TIMEOUT_MS = 5_000;
export const SKILLSPECTOR_VERSION = '1.0.0';
export const SARIF_VERSION = '2.1.0';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const EXTERNAL_SCANNER_MAX_MS = 2_000;

export type TierTreeFile = { readonly content: string };
export type TierTree = Readonly<Record<string, TierTreeFile>>;

export type SarifLevel = 'error' | 'warning' | 'note';

export type SarifResult = {
  readonly ruleId: string;
  readonly level: SarifLevel;
  readonly message: { readonly text: string };
  readonly locations: readonly [
    {
      readonly physicalLocation: {
        readonly artifactLocation: { readonly uri: string };
        readonly region: { readonly startLine: number };
      };
    },
  ];
};

export type SarifLog = {
  readonly version: '2.1.0';
  readonly $schema: string;
  readonly runs: readonly [
    {
      readonly tool: {
        readonly driver: {
          readonly name: string;
          readonly version: string;
          readonly rules: readonly {
            readonly id: string;
            readonly shortDescription: { readonly text: string };
            readonly defaultConfiguration: { readonly level: SarifLevel };
          }[];
        };
      };
      readonly results: readonly SarifResult[];
    },
  ];
};

export type Tier1Finding = {
  readonly ruleId: string;
  readonly severity: RuleSeverity;
  readonly path: string;
  readonly line: number;
  readonly message: string;
};

export type Tier1Report = {
  readonly status: 'passed' | 'blocked';
  readonly sarif: SarifLog;
  readonly findings: readonly Tier1Finding[];
  readonly declaredIntentMismatch: boolean;
  /** Reasons the scan could not complete (timeout, scanner failure); empty when it ran fully. */
  readonly blockedReasons: readonly string[];
};

export type ProcessRunner = (spec: ProcessSpec) => Promise<Result<ProcessResult, AppError>>;

export type Tier1Options = {
  /** Absolute paths of optional external scanners; a configured scanner that fails blocks. */
  readonly scanners?: { readonly gitleaks?: string; readonly bandit?: string };
  readonly run?: ProcessRunner;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};

const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.rb',
  '.pl',
  '.ps1',
]);
const MANIFEST_EXTENSIONS: ReadonlySet<string> = new Set(['.yaml', '.yml', '.json']);

export function classifyFile(filePath: string, content: string): ScanFileKind {
  const extension = path.posix.extname(filePath).toLowerCase();
  if (
    SCRIPT_EXTENSIONS.has(extension) ||
    filePath.startsWith('scripts/') ||
    content.startsWith('#!')
  ) {
    return 'script';
  }
  if (MANIFEST_EXTENSIONS.has(extension)) {
    return 'manifest';
  }
  return 'prose';
}

function levelOf(severity: RuleSeverity): SarifLevel {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'error';
    case 'medium':
      return 'warning';
    case 'low':
      return 'note';
  }
}

function severityFromLevel(level: string): RuleSeverity {
  switch (level.toUpperCase()) {
    case 'HIGH':
      return 'high';
    case 'MEDIUM':
      return 'medium';
    case 'LOW':
      return 'low';
    default:
      return 'high';
  }
}

function buildSarif(findings: readonly Tier1Finding[]): SarifLog {
  const rules = SKILLSPECTOR_RULES.map((rule) => ({
    id: rule.id,
    shortDescription: { text: rule.description },
    defaultConfiguration: { level: levelOf(rule.severity) },
  }));
  const results: SarifResult[] = findings.map((finding) => ({
    ruleId: finding.ruleId,
    level: levelOf(finding.severity),
    message: { text: finding.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: finding.path },
          region: { startLine: finding.line },
        },
      },
    ],
  }));
  return {
    version: SARIF_VERSION,
    $schema: SARIF_SCHEMA,
    runs: [
      {
        tool: { driver: { name: 'skillspector', version: SKILLSPECTOR_VERSION, rules } },
        results,
      },
    ],
  };
}

async function writeTreeTo(root: string, tree: TierTree): Promise<Result<void, AppError>> {
  for (const [filePath, file] of Object.entries(tree)) {
    const target = await resolveInside(root, filePath);
    if (!target.ok) {
      return target;
    }
    await mkdir(path.dirname(target.value), { recursive: true });
    await writeFile(target.value, file.content, { mode: 0o600 });
  }
  return ok(undefined);
}

function timeoutLeft(now: () => number, startedAt: number): number {
  return TIER1_TIMEOUT_MS - (now() - startedAt);
}

function relativeUri(root: string, file: string): string {
  const relative = path.relative(root, file);
  return relative.startsWith('..') ? file : relative.split(path.sep).join('/');
}

async function runExternalScanners(
  tree: TierTree,
  options: Tier1Options,
  findings: Tier1Finding[],
  reasons: string[],
  budgetMs: number,
  now: () => number,
  startedAt: number,
): Promise<void> {
  const scanners = options.scanners;
  if (
    scanners === undefined ||
    (scanners.gitleaks === undefined && scanners.bandit === undefined)
  ) {
    return;
  }
  if (budgetMs <= 0) {
    reasons.push('scan exceeded its time budget');
    return;
  }
  const run = options.run ?? runProcess;
  const root = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-tier1-'));
  try {
    const staged = await writeTreeTo(root, tree);
    if (!staged.ok) {
      reasons.push('external scanners could not be prepared');
      return;
    }
    if (scanners.gitleaks !== undefined) {
      const report = path.join(root, '.gitleaks-report.json');
      const remaining = Math.min(budgetMs, EXTERNAL_SCANNER_MAX_MS, timeoutLeft(now, startedAt));
      if (remaining <= 0) {
        reasons.push('scan exceeded its time budget');
        return;
      }
      const ran = await run({
        command: scanners.gitleaks,
        args: [
          'detect',
          '--no-git',
          '--no-banner',
          '--redact',
          '--exit-code',
          '0',
          '--report-format',
          'json',
          '--report-path',
          report,
          '--source',
          root,
        ],
        cwd: root,
        timeoutMs: remaining,
      });
      if (!ran.ok || ran.value.exitCode !== 0) {
        reasons.push('gitleaks did not run to completion');
      } else {
        try {
          const parsed: unknown = JSON.parse(await readFile(report, 'utf8'));
          if (!Array.isArray(parsed)) {
            reasons.push('gitleaks produced an unreadable report');
          } else {
            for (const item of parsed as readonly Record<string, unknown>[]) {
              const file = typeof item['File'] === 'string' ? item['File'] : '';
              const line = typeof item['StartLine'] === 'number' ? item['StartLine'] : 1;
              const rule = typeof item['RuleID'] === 'string' ? item['RuleID'] : 'unknown';
              findings.push({
                ruleId: `gitleaks/${rule}`,
                severity: 'critical',
                path: relativeUri(root, file),
                line,
                message: `gitleaks detected ${rule}`,
              });
            }
          }
        } catch {
          reasons.push('gitleaks produced an unreadable report');
        }
      }
    }
    if (scanners.bandit !== undefined) {
      const remaining = Math.min(budgetMs, EXTERNAL_SCANNER_MAX_MS, timeoutLeft(now, startedAt));
      if (remaining <= 0) {
        reasons.push('scan exceeded its time budget');
        return;
      }
      const ran = await run({
        command: scanners.bandit,
        args: ['-r', root, '-f', 'json', '-q'],
        cwd: root,
        timeoutMs: remaining,
      });
      if (!ran.ok) {
        reasons.push('bandit did not run to completion');
      } else {
        try {
          const parsed = JSON.parse(ran.value.stdout) as { results?: unknown };
          if (!Array.isArray(parsed.results)) {
            reasons.push('bandit produced an unreadable report');
          } else {
            for (const item of parsed.results as readonly Record<string, unknown>[]) {
              const file = typeof item['filename'] === 'string' ? item['filename'] : '';
              const line = typeof item['line_number'] === 'number' ? item['line_number'] : 1;
              const testId = typeof item['test_id'] === 'string' ? item['test_id'] : 'unknown';
              const severity =
                typeof item['issue_severity'] === 'string'
                  ? severityFromLevel(item['issue_severity'])
                  : 'high';
              findings.push({
                ruleId: `bandit/${testId}`,
                severity,
                path: relativeUri(root, file),
                line,
                message: `bandit reported ${testId}`,
              });
            }
          }
        } catch {
          reasons.push('bandit produced an unreadable report');
        }
      }
    }
  } catch {
    reasons.push('external scanners could not be prepared');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Scans every file of the tree with the rule catalogue. The report is `blocked` when any critical
 * or high result exists, when the time budget runs out, or when a configured external scanner
 * cannot run; blocked reports with a reason mean the scan did not finish.
 */
export async function scanTier1(
  tree: TierTree,
  manifest: ScanManifest,
  options: Tier1Options = {},
): Promise<Result<Tier1Report, AppError>> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TIER1_TIMEOUT_MS;
  const started = now();
  const findings: Tier1Finding[] = [];
  const reasons: string[] = [];
  let timedOut = false;

  const paths = Object.keys(tree).sort();
  fileLoop: for (const filePath of paths) {
    const content = tree[filePath]?.content ?? '';
    const kind = classifyFile(filePath, content);
    const file: ScanFile = {
      path: filePath,
      kind,
      text: content,
      lines: content.split('\n'),
      manifest,
    };
    for (const rule of SKILLSPECTOR_RULES) {
      if (now() - started > timeoutMs) {
        timedOut = true;
        break fileLoop;
      }
      if (rule.target !== 'any' && rule.target !== kind) {
        continue;
      }
      for (const hit of rule.match(file).slice(0, MAX_HITS_PER_RULE)) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          path: filePath,
          line: hit.line,
          message: hit.message,
        });
      }
    }
  }
  if (timedOut) {
    reasons.push('scan exceeded its time budget');
  } else {
    const remaining = timeoutLeft(now, started);
    await runExternalScanners(tree, options, findings, reasons, remaining, now, started);
  }

  const blocking = findings.some(
    (finding) => finding.severity === 'critical' || finding.severity === 'high',
  );
  return ok({
    status: blocking || reasons.length > 0 ? 'blocked' : 'passed',
    sarif: buildSarif(findings),
    findings,
    declaredIntentMismatch: findings.some((finding) =>
      finding.ruleId.startsWith('intent-mismatch/'),
    ),
    blockedReasons: reasons,
  });
}

export type Tier1TreeLoader = (input: {
  packageKey: string;
  version: string;
}) => Promise<Result<{ readonly tree: TierTree; readonly manifest: ScanManifest }, AppError>>;

/** Adapts {@link scanTier1} to the scanner port; a scan that could not finish is an error. */
export class SkillSpectorTier1Scanner implements Tier1Scanner {
  readonly #load: Tier1TreeLoader;
  readonly #options: Tier1Options;

  constructor(load: Tier1TreeLoader, options: Tier1Options = {}) {
    this.#load = load;
    this.#options = options;
  }

  async scan(input: { packageKey: string; version: string }): ReturnType<Tier1Scanner['scan']> {
    const loaded = await this.#load(input);
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const report = await scanTier1(loaded.value.tree, loaded.value.manifest, this.#options);
    if (!report.ok) {
      return err(report.error);
    }
    if (report.value.blockedReasons.length > 0) {
      return err(
        appError('unavailable', 'Static scan did not complete', {
          reasons: report.value.blockedReasons,
        }),
      );
    }
    return ok({
      sarif: report.value.sarif,
      findings: report.value.findings.map((finding) => ({
        ruleId: finding.ruleId,
        severity: finding.severity,
      })),
      declaredIntentMismatch: report.value.declaredIntentMismatch,
    });
  }
}

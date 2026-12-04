// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { QmdControlAdapter } from '@ambrosio/adapters/eval';
import {
  FsConvertedMarkdownStore,
  FsSourceFileEraser,
  LocalDocumentConverter,
} from '@ambrosio/adapters/fs';
import {
  PgAcceptanceFileSource,
  PgApprovalRepository,
  PgCanaryCorpus,
  PgContestRecheckReader,
  PgDreamCheckpointsRepository,
  PgDreamDirtySet,
  PgEvalUnitOfWork,
  PgExtractionCacheRepository,
  PgGateCandidatesRepository,
  PgGateViewReader,
  PgIngestDedupeLookup,
  PgIngestProposalReader,
  PgPrivacyPurgePort,
  PgProposalRejector,
  PgSandboxCandidatesRepository,
  PgSourceRepository,
  PgUnitStatePort,
  PgValidatorContextReader,
} from '@ambrosio/adapters/postgres';
import { PgReadOnlySqlExecutor } from '@ambrosio/adapters/sql';
import { GateProbeRunner, sandboxRunHex } from '@ambrosio/app-eval';
import { DecisionIntelligenceService, PatternClassificationScanner } from '@ambrosio/app-knowledge';
import { APPROVED_LOCAL_LICENSES, checkLocalLicense } from '@ambrosio/domain-platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildContainer, type Container, type WorkspaceServices } from './container.js';
import { BINDING_ROWS, type BindingRow, type PoolName } from './container/ledger.js';
import { WORKSPACE_SQL_TABLES } from './container/sql-services.js';
import {
  NoRetrievalCache,
  ReadPoolDedupeLookup,
  WorkspaceBackupLister,
} from './container/support.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type ServerFakes,
  type TempHome,
} from './test-support/server-fakes.js';
import {
  EvalTuningBridge,
  RouterEvalAnswerModel,
  RouterJudge,
  RouterModelProfileAvailability,
} from './wiring/eval-bridges.js';
import {
  ContestRecheckBridge,
  EventDigestSink,
  RetrievalProbeAnswerer,
  RouterIngestModelJobs,
  RouterRepairPort,
  T3ProbeBridge,
} from './wiring/knowledge-bridges.js';

const SOURCE_ROOT = import.meta.dirname;

function productionSources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'test-support') {
        found.push(...productionSources(full));
      }
    } else if (
      full.endsWith('.ts') &&
      !full.endsWith('.test.ts') &&
      !path.basename(full).includes('test-support')
    ) {
      found.push(full);
    }
  }
  return found;
}

type Fixture = {
  readonly temp: TempHome;
  readonly fakes: ServerFakes;
  readonly container: Container;
};

async function createFixture(slugs: readonly string[]): Promise<Fixture> {
  const temp = await createTempHome();
  const config = await loadTestConfig(temp.home);
  const fakes = createServerFakes();
  await registerTestWorkspaces(fakes.files, temp.home, slugs);
  const built = await buildContainer(config, fakes.overrides);
  if (!built.ok) {
    throw new Error(`the container did not build: ${built.error.message}`);
  }
  return { temp, fakes, container: built.value };
}

describe('buildContainer', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await createFixture(['acme-core', 'acme-study']);
  });

  afterEach(async () => {
    await fixture.container.close();
    await fixture.temp.remove();
  });

  it('opens no database pool until a workspace is first requested', () => {
    expect(fixture.fakes.pools.pools).toHaveLength(0);
  });

  it('opens one pool per database role against that workspace database only', async () => {
    const workspace = await fixture.container.forWorkspace('acme-core');
    expect(workspace.ok).toBe(true);

    const opened = fixture.fakes.pools.pools;
    expect(opened.map((pool) => pool.applicationName.split(':').at(-1)).sort()).toEqual(
      ['app', 'dream', 'eval', 'ingest', 'meta', 'privacy', 'read', 'review', 'sql_ro'].sort(),
    );
    expect(new Set(opened.map((pool) => pool.database))).toEqual(
      new Set(['ambrosio_ws_acme_core']),
    );
    expect(new Set(opened.map((pool) => pool.user)).size).toBe(opened.length);
  });

  it('gives each workspace its own database, keychain, root and pools', async () => {
    const first = await fixture.container.forWorkspace('acme-core');
    const second = await fixture.container.forWorkspace('acme-study');
    if (!first.ok || !second.ok) {
      throw new Error('both workspaces should open');
    }

    expect(first.value.services.root).not.toBe(second.value.services.root);
    expect(first.value.services.root.endsWith(path.join('workspaces', 'acme-core'))).toBe(true);
    expect(fixture.fakes.secrets.created).toEqual(['acme-core', 'acme-study']);
    expect(first.value.services.secrets).not.toBe(second.value.services.secrets);
    expect(first.value.services.pools).not.toBe(second.value.services.pools);
    expect(first.value.services.approvals).not.toBe(second.value.services.approvals);
    const databases = new Set(fixture.fakes.pools.pools.map((pool) => pool.database));
    expect(databases).toEqual(new Set(['ambrosio_ws_acme_core', 'ambrosio_ws_acme_study']));
  });

  it('builds a workspace once and hands every caller the same container', async () => {
    const first = await fixture.container.forWorkspace('acme-core');
    const again = await fixture.container.forWorkspace('acme-core');
    if (!first.ok || !again.ok) {
      throw new Error('the workspace should open');
    }
    expect(again.value).toBe(first.value);
    expect(fixture.fakes.secrets.created).toEqual(['acme-core']);
  });

  it('refuses a workspace that is not registered', async () => {
    const missing = await fixture.container.forWorkspace('not-registered');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('not_found');
    }
    expect(fixture.fakes.pools.pools).toHaveLength(0);
  });

  it('shares one local runtime monitor and loopback guard across workspaces', async () => {
    const first = await fixture.container.forWorkspace('acme-core');
    const second = await fixture.container.forWorkspace('acme-study');
    if (!first.ok || !second.ok) {
      throw new Error('both workspaces should open');
    }
    expect(second.value.services.localRuntime).toBe(first.value.services.localRuntime);
    expect(second.value.services.localRuntime.monitor).toBe(
      first.value.services.localRuntime.monitor,
    );
    expect(second.value.services.localRuntime.guard).toBe(first.value.services.localRuntime.guard);
  });

  it('passes the approval service itself as the gate and never an allow-all gate', async () => {
    const workspace = await fixture.container.forWorkspace('acme-core');
    if (!workspace.ok) {
      throw new Error('the workspace should open');
    }
    expect(workspace.value.services.gate).toBe(workspace.value.services.approvals);
    expect(workspace.value.services.reviewApprovals).not.toBe(workspace.value.services.approvals);
  });

  it('binds the adapter set from the slots, with real defaults for tickets and GitHub', async () => {
    const workspace = await fixture.container.forWorkspace('acme-core');
    if (!workspace.ok) {
      throw new Error('the workspace should open');
    }
    const { adapters, capabilities } = workspace.value.services;
    expect(adapters.tickets.list().map((kind) => kind.id)).toContain('none');
    expect(typeof adapters.github.fetchPr).toBe('function');
    expect(adapters.slack).toBeNull();
    expect(adapters.harnesses.size).toBe(0);
    expect(capabilities['ticketProviders']).toEqual({ state: 'wired' });
    expect(capabilities['github']).toEqual({ state: 'wired' });
    expect(capabilities['slack']?.state).toBe('unavailable');
    expect(capabilities['harnesses']?.state).toBe('unavailable');
  });

  it('keeps its own supervisor hooks when a caller adds more', async () => {
    const activated: string[] = [];
    fixture.container.hooks.hooks({
      onActivated: (handle) => {
        activated.push(handle.slug);
        return Promise.resolve();
      },
    });
    const opened = await fixture.container.forWorkspace('acme-core');
    expect(opened.ok).toBe(true);
    expect(activated).toEqual(['acme-core']);
  });

  it('closes a hibernated workspace and reopens it on the next request', async () => {
    const first = await fixture.container.forWorkspace('acme-core');
    if (!first.ok) {
      throw new Error('the workspace should open');
    }
    const hibernated = await fixture.container.supervisor.hibernateWorkspace('acme-core');
    expect(hibernated.ok).toBe(true);
    expect(fixture.fakes.pools.pools.every((pool) => pool.ended === 1)).toBe(true);
    expect(fixture.fakes.pools.pools).toHaveLength(9);

    const reopened = await fixture.container.forWorkspace('acme-core');
    if (!reopened.ok) {
      throw new Error('the workspace should reopen');
    }
    expect(reopened.value).not.toBe(first.value);
    expect(fixture.fakes.pools.pools).toHaveLength(18);
  });

  it('keeps one workspace active while concurrent workspaces are off', async () => {
    await fixture.container.forWorkspace('acme-core');
    await fixture.container.forWorkspace('acme-study');

    const byDatabase = (database: string) =>
      fixture.fakes.pools.pools.filter((pool) => pool.database === database);
    expect(byDatabase('ambrosio_ws_acme_core').every((pool) => pool.ended === 1)).toBe(true);
    expect(byDatabase('ambrosio_ws_acme_study').every((pool) => pool.ended === 0)).toBe(true);
  });

  it('closes every pool exactly once, last, and does nothing the second time', async () => {
    await fixture.container.forWorkspace('acme-core');
    await fixture.container.forWorkspace('acme-study');

    const first = await fixture.container.close();
    const second = await fixture.container.close();

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const { events, pools } = fixture.fakes.pools;
    expect(pools).toHaveLength(18);
    expect(pools.every((pool) => pool.ended === 1)).toBe(true);
    for (const pool of pools) {
      expect(events.indexOf(`ended:${pool.applicationName}`)).toBeGreaterThan(
        events.indexOf(`opened:${pool.applicationName}`),
      );
    }
  });

  it('records the order a workspace releases what it holds, pools last', async () => {
    const opened = await fixture.container.forWorkspace('acme-core');
    if (!opened.ok) {
      throw new Error('the workspace should open');
    }
    await opened.value.close();
    await opened.value.close();
    const closeLog = (opened.value as unknown as { closeLog: string[] }).closeLog;
    expect(closeLog).toEqual(['services', 'pools']);
  });
});

describe('composition root imports', () => {
  it('never imports a testing subpath or an allow-all gate from production sources', () => {
    const offenders = productionSources(SOURCE_ROOT).filter((file) => {
      const text = readFileSync(file, 'utf8');
      return /from\s+'@ambrosio\/[a-z-]+\/testing'|@ambrosio\/testing|AllowAllGate|allowAll/.test(
        text,
      );
    });
    expect(offenders).toEqual([]);
  });
});

const fieldOf = (owner: unknown, name: string): unknown => (owner as Record<string, unknown>)[name];
const portsOf = (service: unknown): Record<string, unknown> =>
  fieldOf(service, 'ports') as Record<string, unknown>;
const depsOf = (service: unknown): Record<string, unknown> =>
  fieldOf(service, 'deps') as Record<string, unknown>;

type Expectation = {
  /** The object the consuming service actually holds. */
  readonly held: (w: WorkspaceServices) => unknown;
  /** The pool the consuming service runs it on, read from the service and not from the ledger. */
  readonly pool: (w: WorkspaceServices, held: unknown) => PoolName;
  readonly check: (held: unknown, w: WorkspaceServices) => void;
};

const roleOfUow = (w: WorkspaceServices, uow: unknown): PoolName => {
  const role = w.bindings.roleOf(uow as object);
  if (role === undefined) {
    throw new Error('the consuming service runs on a unit of work this workspace did not open');
  }
  return role;
};
const none = (): PoolName => 'none';

const SANDBOX_RUN_ID = '00000000-0000-4000-8000-000000000001';

function sandboxSource(w: WorkspaceServices): Parameters<WorkspaceServices['evaluation']['evalRetrieval']>[0] {
  const runHex = sandboxRunHex(SANDBOX_RUN_ID);
  return {
    kind: 'sandbox',
    handle: {
      runId: SANDBOX_RUN_ID,
      runHex,
      schema: `eval_run_${runHex}`,
      scratchDir: path.join(w.root, 'eval', 'scratch', runHex),
    },
    question: { asOf: '2026-01-01T00:00:00.000Z', workItemId: null },
  };
}

const GATE_SOURCE = { kind: 'gate', changesetId: null, watermark: 0 } as const;

const EXPECTATIONS: Readonly<Record<BindingRow, Expectation>> = {
  AcceptanceFileSource: {
    held: (w) => portsOf(w.knowledge.changesets)['acceptance'],
    pool: (w, held) => roleOfUow(w, fieldOf(held, 'uow')),
    check: (held) => expect(held).toBeInstanceOf(PgAcceptanceFileSource),
  },
  ModelProfileAvailability: {
    held: (w) => portsOf(w.knowledge.changesets)['profiles'],
    pool: none,
    check: (held, w) => {
      expect(held).toBeInstanceOf(RouterModelProfileAvailability);
      expect(held).toBe(w.evaluation.bridges.profileAvailability);
    },
  },
  ProbeRunner: {
    held: (w) => portsOf(w.knowledge.changesets)['probes'],
    pool: (w, held) => roleOfUow(w, portsOf(held)['uow']),
    check: (held) => expect(held).toBeInstanceOf(GateProbeRunner),
  },
  ValidatorContextPort: {
    held: (w) => portsOf(w.knowledge.pipeline)['validatorContext'],
    pool: (w) => roleOfUow(w, fieldOf(portsOf(w.knowledge.pipeline)['pools'], 'read')),
    check: (held) => expect(held).toBeInstanceOf(PgValidatorContextReader),
  },
  RepairPort: {
    held: (w) => portsOf(w.knowledge.pipeline)['repair'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(RouterRepairPort),
  },
  SkippedStepCollector: {
    held: (w) => portsOf(w.knowledge.pipeline)['digest'],
    pool: (w, held) => roleOfUow(w, fieldOf(fieldOf(held, 'deps'), 'uow')),
    check: (held) => expect(held).toBeInstanceOf(EventDigestSink),
  },
  DigestAlertSink: {
    held: (w) => portsOf(w.knowledge.ingest)['alerts'],
    pool: (w, held) => roleOfUow(w, fieldOf(fieldOf(held, 'deps'), 'uow')),
    check: (held, w) => {
      expect(held).toBeInstanceOf(EventDigestSink);
      expect(held).toBe(portsOf(w.knowledge.pipeline)['digest']);
    },
  },
  'ArmContextPort.treatmentForGate': {
    held: (w) => w.evaluation.evalRetrieval,
    pool: (w) => roleOfUow(w, depsOf(w.evaluation.evalRetrieval(GATE_SOURCE))['uow']),
    check: (_held, w) => {
      const retrieval = w.evaluation.evalRetrieval(GATE_SOURCE);
      expect(portsOf(retrieval)['index']).toBeInstanceOf(PgGateCandidatesRepository);
      expect(portsOf(retrieval)['cache']).toBeInstanceOf(NoRetrievalCache);
    },
  },
  'ArmContextPort.treatment': {
    held: (w) => w.evaluation.evalRetrieval,
    pool: (w) => roleOfUow(w, depsOf(w.evaluation.evalRetrieval(sandboxSource(w)))['uow']),
    check: (_held, w) => {
      const retrieval = w.evaluation.evalRetrieval(sandboxSource(w));
      expect(portsOf(retrieval)['index']).toBeInstanceOf(PgSandboxCandidatesRepository);
      expect(portsOf(retrieval)['cache']).toBeInstanceOf(NoRetrievalCache);
    },
  },
  EvalUnitOfWork: {
    held: (w) => portsOf(w.evaluation.golden)['uow'],
    pool: (w, held) => roleOfUow(w, held),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgEvalUnitOfWork);
      expect(held).toBe(w.pools.evalUow);
    },
  },
  CanaryCorpusPort: {
    held: (w) => portsOf(w.evaluation.canary)['corpus'],
    pool: (w, held) => roleOfUow(w, fieldOf(held, 'uow')),
    check: (held) => expect(held).toBeInstanceOf(PgCanaryCorpus),
  },
  QmdControlPort: {
    held: (w) => portsOf(w.evaluation.arms)['qmd'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(QmdControlAdapter),
  },
  ProbeRetrievalPort: {
    held: (w) => portsOf(w.knowledge.ingest)['probes'],
    pool: (w) => roleOfUow(w, depsOf(w.knowledge.retrieval)['uow']),
    check: (held) => expect(held).toBeInstanceOf(RetrievalProbeAnswerer),
  },
  EvalTuningSink: {
    held: (w) => portsOf(w.knowledge.ingest)['tuning'],
    pool: (w) => roleOfUow(w, portsOf(w.evaluation.golden)['uow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(EvalTuningBridge);
      expect(held).toBe(w.evaluation.bridges.tuning);
    },
  },
  ConvertedMarkdownStore: {
    held: (w) => portsOf(w.knowledge.ingest)['converted'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(FsConvertedMarkdownStore),
  },
  IngestProposalReader: {
    held: (w) => portsOf(w.knowledge.ingest)['proposals'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.ingest)['ingestUow']),
    check: (held) => expect(held).toBeInstanceOf(PgIngestProposalReader),
  },
  ProposalRejector: {
    held: (w) => portsOf(w.knowledge.contests)['rejector'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.contests)['uow']),
    check: (held) => expect(held).toBeInstanceOf(PgProposalRejector),
  },
  RetractionCascadePort: {
    held: (w) => portsOf(w.knowledge.sourceEvents)['retraction'],
    pool: (w, held) => roleOfUow(w, depsOf(held)['uow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(DecisionIntelligenceService);
      expect(held).toBe(w.knowledge.decisions);
    },
  },
  ContestRecheckReader: {
    held: (w) => portsOf(w.knowledge.dream)['rechecks'],
    pool: (w) => roleOfUow(w, depsOf(w.knowledge.dream)['uow']),
    check: (held) => expect(held).toBeInstanceOf(PgContestRecheckReader),
  },
  ContestRecheckPort: {
    held: (w) => portsOf(w.knowledge.dream)['contestRecheck'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.contests)['uow']),
    check: (held) => expect(held).toBeInstanceOf(ContestRecheckBridge),
  },
  BackupLister: {
    held: (w) => portsOf(w.knowledge.purge)['backups'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(WorkspaceBackupLister),
  },
  SourceStore: {
    held: (w) => portsOf(w.knowledge.ingest)['sources'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.ingest)['ingestUow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgSourceRepository);
      expect(portsOf(w.knowledge.sourceEvents)['sources']).toBe(held);
    },
  },
  PrivacyPurgePort: {
    held: (w) => portsOf(w.knowledge.sourceEvents)['purge'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.sourceEvents)['privacyUow']),
    check: (held) => expect(held).toBeInstanceOf(PgPrivacyPurgePort),
  },
  UnitStatePort: {
    held: (w) => portsOf(w.knowledge.contests)['units'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.contests)['uow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgUnitStatePort);
      expect(portsOf(w.knowledge.sourceEvents)['units']).toBe(held);
      expect(roleOfUow(w, depsOf(w.knowledge.sourceEvents)['uow'])).toBe('review');
    },
  },
  DreamDirtySet: {
    held: (w) => portsOf(w.knowledge.contests)['dirty'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.contests)['uow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgDreamDirtySet);
      expect(portsOf(w.knowledge.sourceEvents)['dirty']).toBe(held);
    },
  },
  IngestDedupeLookup: {
    held: (w) => portsOf(w.knowledge.ingest)['dedupe'],
    pool: (w, held) => roleOfUow(w, fieldOf(held, 'uow')),
    check: (held) => {
      expect(held).toBeInstanceOf(ReadPoolDedupeLookup);
      expect(fieldOf(held, 'inner')).toBeInstanceOf(PgIngestDedupeLookup);
    },
  },
  ExtractionCache: {
    held: (w) => portsOf(w.knowledge.ingest)['cache'],
    pool: (w) => roleOfUow(w, portsOf(w.knowledge.ingest)['ingestUow']),
    check: (held) => expect(held).toBeInstanceOf(PgExtractionCacheRepository),
  },
  DocumentConverter: {
    held: (w) => portsOf(w.knowledge.ingest)['converter'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(LocalDocumentConverter),
  },
  SourceFileEraser: {
    held: (w) => portsOf(w.knowledge.sourceEvents)['files'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(FsSourceFileEraser),
  },
  ClassificationScanner: {
    held: (w) => portsOf(w.knowledge.ingest)['scanner'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(PatternClassificationScanner),
  },
  ModelJobs: {
    held: (w) => portsOf(w.knowledge.ingest)['models'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(RouterIngestModelJobs),
  },
  ContestRegistrar: {
    held: (w) => portsOf(w.knowledge.ingest)['contests'],
    pool: (w, held) => roleOfUow(w, portsOf(held)['uow']),
    check: (held, w) => expect(held).toBe(w.knowledge.contests),
  },
  PoolUnitsOfWork: {
    held: (w) => portsOf(w.knowledge.pipeline)['pools'],
    pool: () => 'all',
    check: (held, w) => {
      expect(fieldOf(held, 'review')).toBe(w.pools.uows.review);
      expect(fieldOf(held, 'read')).toBe(w.pools.uows.read);
      expect(fieldOf(held, 'app')).toBe(w.pools.uows.app);
    },
  },
  ApprovalRepository: {
    held: (w) => portsOf(w.knowledge.accept)['approvals'],
    pool: (w, held) => roleOfUow(w, fieldOf(held, 'uow')),
    check: (held, w) => {
      expect(held).toBe(w.reviewApprovals);
      expect(fieldOf(held, 'approvals')).toBeInstanceOf(PgApprovalRepository);
      expect(fieldOf(held, 'approvals')).not.toBe(fieldOf(w.approvals, 'approvals'));
    },
  },
  GateViewReader: {
    held: (w) => portsOf(w.evaluation.probes)['gate'],
    pool: (w) => roleOfUow(w, portsOf(w.evaluation.probes)['uow']),
    check: (held) => expect(held).toBeInstanceOf(PgGateViewReader),
  },
  JudgePort: {
    held: (w) => portsOf(w.evaluation.scorer)['judge'],
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(RouterJudge),
  },
  EvalAnswerModel: {
    held: (w) => portsOf(w.evaluation.arms)['model'],
    pool: none,
    check: (held, w) => {
      expect(held).toBeInstanceOf(RouterEvalAnswerModel);
      expect(portsOf(w.evaluation.probes)['model']).toBe(held);
    },
  },
  T3ProbeRunner: {
    held: (w) => w.evaluation.t3Runner,
    pool: none,
    check: (held) => expect(held).toBeInstanceOf(T3ProbeBridge),
  },
  LocalRuntimeAdmission: {
    held: (w) => w.localRuntime,
    pool: none,
    check: (held, w) => {
      expect(fieldOf(held, 'monitor')).toBe(w.localRuntime.monitor);
      expect(fieldOf(held, 'checkLicense')).toBe(checkLocalLicense);
    },
  },
  DreamRunRepository: {
    held: (w) => portsOf(w.knowledge.dreamRuns)['runs'],
    pool: (w) => roleOfUow(w, depsOf(w.knowledge.dreamRuns)['uow']),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgDreamCheckpointsRepository);
      expect(roleOfUow(w, depsOf(w.knowledge.dream)['uow'])).toBe('dream');
    },
  },
  ReadOnlySqlExecutor: {
    held: (w) => fieldOf(w.sql.service, 'executor'),
    pool: (w) => roleOfUow(w, w.pools.sqlRo),
    check: (held, w) => {
      expect(held).toBeInstanceOf(PgReadOnlySqlExecutor);
      expect(held).toBe(w.sql.executor);
    },
  },
};

describe('port binding table', () => {
  let fixture: Fixture;
  let services: WorkspaceServices;

  beforeEach(async () => {
    fixture = await createFixture(['acme-core', 'acme-study']);
    const opened = await fixture.container.forWorkspace('acme-core');
    if (!opened.ok) {
      throw new Error('the workspace should open');
    }
    services = opened.value.services;
  });

  afterEach(async () => {
    await fixture.container.close();
    await fixture.temp.remove();
  });

  it('has an expectation for every row and nothing else', () => {
    expect(Object.keys(EXPECTATIONS).sort()).toEqual([...BINDING_ROWS].sort());
    expect(services.bindings.entries().map((binding) => binding.row).sort()).toEqual(
      [...BINDING_ROWS].sort(),
    );
  });

  it.each(BINDING_ROWS)('binds %s to its implementation on the named pool', (row) => {
    const expectation = EXPECTATIONS[row];
    const held = expectation.held(services);
    const binding = services.bindings.get(row);

    expect(held).toBeDefined();
    expectation.check(held, services);
    expect(binding?.implementation).toBe(held);
    expect(binding?.pool).toBe(expectation.pool(services, held));
  });

  it('serves a gate retrieval from the eval pool and writes no retrieval cache rows', async () => {
    for (const pool of fixture.fakes.pools.pools) {
      pool.statements.splice(0);
    }
    const retrieval = services.evaluation.evalRetrieval({
      kind: 'gate',
      changesetId: null,
      watermark: 0,
    });
    const result = await retrieval.retrieve(
      { ...services.ctx, workspaceId: '0191a2b3-0000-7000-8000-000000000001' },
      { text: 'how are refunds handled', scopes: [] },
    );

    expect(result.ok ? null : result.error).toBeNull();
    const byRole = (role: string): string[] =>
      fixture.fakes.pools.pools
        .filter((pool) => pool.applicationName.endsWith(`:${role}`))
        .flatMap((pool) => pool.statements);
    const everywhereElse = fixture.fakes.pools.pools
      .filter((pool) => !pool.applicationName.endsWith(':eval'))
      .flatMap((pool) => pool.statements);
    expect(byRole('eval').length).toBeGreaterThan(0);
    expect(everywhereElse).toEqual([]);
    const written = [...byRole('eval'), ...everywhereElse].filter((statement) =>
      statement.includes('retrieval_cache'),
    );
    expect(written).toEqual([]);
  });

  it('runs generated SQL on the sql_ro pool and on no other pool', async () => {
    for (const pool of fixture.fakes.pools.pools) {
      pool.statements.splice(0);
    }
    const target = services.sql.targets.resolve(services.sql.defaultTarget);
    if (target === null) {
      throw new Error('the workspace target should be registered');
    }

    const ran = await services.sql.executor.run(
      target,
      'SELECT id FROM public.sql_ro_runs LIMIT 1',
      { maxRows: 1 },
    );

    expect(ran.ok ? null : ran.error).toBeNull();
    const statementsOf = (role: string): string[] =>
      fixture.fakes.pools.pools
        .filter((pool) => pool.applicationName.endsWith(`:${role}`))
        .flatMap((pool) => pool.statements);
    expect(statementsOf('sql_ro').some((statement) => statement.includes('sql_ro_runs'))).toBe(
      true,
    );
    const elsewhere = fixture.fakes.pools.pools
      .filter((pool) => !pool.applicationName.endsWith(':sql_ro'))
      .flatMap((pool) => pool.statements);
    expect(elsewhere).toEqual([]);
  });

  it('registers only the metrics views as the tables generated SQL may read', () => {
    const target = services.sql.targets.resolve(services.sql.defaultTarget);
    expect(target?.allowedTables).toEqual(WORKSPACE_SQL_TABLES);
    expect(target?.allowedTables.every((table) => table.startsWith('public.sql_ro_'))).toBe(true);
  });

  it('refuses a SQL question while no drafter is composed', async () => {
    const asked = await services.sql.service.ask(services.ctx, {
      question: 'how many runs failed last week',
      target: services.sql.defaultTarget,
    });

    expect(asked.ok).toBe(false);
    if (!asked.ok) {
      expect(asked.error.code).toBe('unavailable');
    }
  });

  it('records every MCP tool call on the app pool and refuses a tool without an implementation', async () => {
    const opened = await fixture.container.forWorkspace('acme-core');
    if (!opened.ok) {
      throw new Error('the workspace should open');
    }
    for (const pool of fixture.fakes.pools.pools) {
      pool.statements.splice(0);
    }

    const response = await opened.value.dispatcher.dispatch(
      services.ctx,
      { scope: 'owner' },
      { tool: 'search', arguments: { query: 'refund policy' }, sessionId: 'session-1' },
    );

    expect(response.ok).toBe(false);
    if (!response.ok) {
      expect(response.error.code).toBe('unavailable');
    }
    const logged = fixture.fakes.pools.pools
      .filter((pool) => pool.applicationName.endsWith(':app'))
      .flatMap((pool) => pool.statements)
      .filter((statement) => statement.includes('"public"."mcp_call"'));
    expect(logged.length).toBeGreaterThan(0);
  });

  it('refuses a run-scoped MCP call because no run context can be resolved', async () => {
    const opened = await fixture.container.forWorkspace('acme-core');
    if (!opened.ok) {
      throw new Error('the workspace should open');
    }

    const response = await opened.value.dispatcher.dispatch(
      services.ctx,
      { scope: 'run-read', runId: '0191a2b3-0000-7000-8000-00000000000a' },
      { tool: 'search', arguments: { query: 'refund policy' } },
    );

    expect(response.ok).toBe(false);
  });

  it('keeps exactly one model profile availability implementation in the container', () => {
    const implementations = services.bindings
      .entries()
      .filter((binding) => binding.implementation instanceof RouterModelProfileAvailability);
    expect(implementations.map((binding) => binding.row)).toEqual(['ModelProfileAvailability']);
  });

  it('refuses a backup listing because no owner credential is registered', async () => {
    const backups = portsOf(services.knowledge.purge)['backups'] as WorkspaceBackupLister;
    const listed = await backups.list();
    expect(listed.ok).toBe(false);
  });

  it('runs the library on the review pool, the only runtime role that may write books', () => {
    expect(roleOfUow(services, depsOf(services.knowledge.library)['uow'])).toBe('review');
  });

  it('shares one local runtime between workspaces, with both slots usable from either', async () => {
    const study = await fixture.container.forWorkspace('acme-study');
    if (!study.ok) {
      throw new Error('the second workspace should open');
    }
    const host = services.localRuntime;
    expect(study.value.services.localRuntime).toBe(host);
    expect(study.value.services.bindings.get('LocalRuntimeAdmission')?.implementation).toBe(host);
    expect(services.bindings.get('LocalRuntimeAdmission')?.implementation).toBe(host);

    const job = (signal: AbortSignal) =>
      ({ tier: 'L1', lane: 'interactive', hardwareTier: 'gb_8_12', signal }) as const;
    const first = await services.localRuntime.monitor.admit(job(new AbortController().signal));
    const second = await study.value.services.localRuntime.monitor.admit(
      job(new AbortController().signal),
    );
    expect(first.ok && second.ok).toBe(true);

    const abort = new AbortController();
    const queued = services.localRuntime.monitor.admit({
      tier: 'L2',
      lane: 'background',
      hardwareTier: 'gb_8_12',
      signal: abort.signal,
    });
    await new Promise((resolve) => setImmediate(resolve));
    abort.abort();
    expect((await queued).ok).toBe(false);

    if (first.ok) {
      first.value.release();
    }
    const afterRelease = await study.value.services.localRuntime.monitor.admit(
      job(new AbortController().signal),
    );
    expect(afterRelease.ok).toBe(true);
  });

  it('admits local models by memory tier and by the approved licence list', async () => {
    const tooLarge = await services.localRuntime.monitor.admit({
      tier: 'L1',
      lane: 'interactive',
      hardwareTier: 'gb_48_plus',
      signal: new AbortController().signal,
    });
    expect(tooLarge.ok).toBe(false);

    const approved = APPROVED_LOCAL_LICENSES[0];
    expect(services.localRuntime.checkLicense(approved).ok).toBe(true);
    expect(services.localRuntime.checkLicense('Proprietary-Terms').ok).toBe(false);
    const adapterDeps = services.localRuntime.adapterDeps('http://127.0.0.1:11434');
    expect(adapterDeps.checkLicense).toBe(checkLocalLicense);
    expect(adapterDeps.monitor).toBe(services.localRuntime.monitor);
    expect(adapterDeps.guard).toBe(services.localRuntime.guard);
  });
});

// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the feature hub ports.

import type { Tx } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import type {
  AffinityRow,
  ChangelogEntry,
  HubBookMount,
  HubPr,
  HubSpec,
  HubTicket,
  RollingSummary,
} from '@ambrosio/domain-projects';

import type {
  AffinityOutcomeInput,
  HubArtifactSources,
  HubPackage,
  HubSummaryStore,
  ProjectChangelogRepository,
  RepoAgentAffinityRepository,
  RollingSummaryDrafter,
} from '../ports/hub';

export class StaticHubSources implements HubArtifactSources {
  tickets: readonly HubTicket[] = [];
  specs: readonly HubSpec[] = [];
  prs: readonly HubPr[] = [];
  books: readonly HubBookMount[] = [];
  packages: readonly HubPackage[] = [];

  ticketIssues(): Promise<Result<readonly HubTicket[]>> {
    return Promise.resolve(ok(this.tickets));
  }

  specRevisions(): Promise<Result<readonly HubSpec[]>> {
    return Promise.resolve(ok(this.specs));
  }

  pullRequests(): Promise<Result<readonly HubPr[]>> {
    return Promise.resolve(ok(this.prs));
  }

  mountedBooks(): Promise<Result<readonly HubBookMount[]>> {
    return Promise.resolve(ok(this.books));
  }

  featurePackages(): Promise<Result<readonly HubPackage[]>> {
    return Promise.resolve(ok(this.packages));
  }
}

export class InMemoryChangelogRepository implements ProjectChangelogRepository {
  readonly entries: { readonly projectId: string; readonly entry: ChangelogEntry }[] = [];

  append(_tx: Tx, projectId: string, entry: ChangelogEntry): Promise<Result<void>> {
    this.entries.push({ projectId, entry });
    return Promise.resolve(ok(undefined));
  }

  listSince(_tx: Tx, projectId: string, since: string): Promise<Result<readonly ChangelogEntry[]>> {
    return Promise.resolve(
      ok(
        this.entries
          .filter((row) => row.projectId === projectId && row.entry.recordedAt >= since)
          .map((row) => row.entry),
      ),
    );
  }
}

export class InMemorySummaryStore implements HubSummaryStore {
  readonly summaries = new Map<string, RollingSummary>();

  get(_tx: Tx, projectId: string): Promise<Result<RollingSummary | null>> {
    return Promise.resolve(ok(this.summaries.get(projectId) ?? null));
  }

  put(_tx: Tx, projectId: string, summary: RollingSummary): Promise<Result<void>> {
    this.summaries.set(projectId, summary);
    return Promise.resolve(ok(undefined));
  }
}

export class ScriptedSummaryDrafter implements RollingSummaryDrafter {
  text: string;

  constructor(text = '') {
    this.text = text;
  }

  draft(): Promise<Result<string>> {
    return Promise.resolve(ok(this.text));
  }
}

export class InMemoryAffinityRepository implements RepoAgentAffinityRepository {
  readonly rows = new Map<string, AffinityRow>();

  recordOutcome(_tx: Tx, outcome: AffinityOutcomeInput): Promise<Result<void>> {
    const key = `${outcome.repoSlug}\u0000${outcome.packageKey}`;
    const prior = this.rows.get(key);
    this.rows.set(key, {
      repoSlug: outcome.repoSlug,
      packageKey: outcome.packageKey,
      cleanMerges: (prior?.cleanMerges ?? 0) + (outcome.cleanMerge ? 1 : 0),
      merges: (prior?.merges ?? 0) + 1,
      verdictsAccepted: (prior?.verdictsAccepted ?? 0) + (outcome.verdictAccepted ? 1 : 0),
      verdictsTotal: (prior?.verdictsTotal ?? 0) + 1,
    });
    return Promise.resolve(ok(undefined));
  }

  topForRepo(_tx: Tx, repoSlug: string): Promise<Result<readonly AffinityRow[]>> {
    return Promise.resolve(ok([...this.rows.values()].filter((row) => row.repoSlug === repoSlug)));
  }
}

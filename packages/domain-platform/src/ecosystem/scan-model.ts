// SPDX-License-Identifier: Apache-2.0
// Ecosystem scan item model and token estimates for the read-only audit.

import { estimateTokens, type Iso8601 } from '@ambrosio/kernel';
import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

export type McpToolCapability = 'read' | 'write' | 'unknown';

export interface McpTool {
  readonly name: string;
  readonly capability: McpToolCapability;
}

interface EcosystemScanItemShared {
  readonly contentHash: string;
  readonly trackedInGit: boolean;
  readonly lastUsedAt: Iso8601 | null;
  readonly mcpTools?: readonly McpTool[];
  /** When false, a rule is on-demand rather than injected every run. */
  readonly alwaysApply?: boolean;
}

type ManifestEntryWithKind<K extends EcosystemItemKind> = Omit<EcosystemManifestEntry, 'kind'> & {
  readonly kind: K;
};

type EcosystemNonMarkdownKind =
  'env-name' | 'mcp-server' | 'settings' | 'hook' | 'plugin' | 'extension';

type EcosystemMarkdownItemKind = Exclude<EcosystemItemKind, EcosystemNonMarkdownKind>;

export type EcosystemScanItem =
  | (EcosystemScanItemShared & {
      readonly entry: ManifestEntryWithKind<EcosystemNonMarkdownKind>;
      readonly content?: never;
    })
  | (EcosystemScanItemShared & {
      readonly entry: ManifestEntryWithKind<EcosystemMarkdownItemKind>;
      readonly content?: string;
    });

/** Lexicographic path order by UTF-16 code units (stable across runtimes). */
export function compareEcosystemPath(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** Kinds whose markdown is injected into every agent run (rules and repo guidance). */
export const ALWAYS_ON_KINDS: readonly EcosystemItemKind[] = ['rule', 'guidance'] as const;

const ON_DEMAND_KINDS: readonly EcosystemItemKind[] = ['skill', 'agent', 'command'] as const;

function isOnDemandKind(kind: EcosystemItemKind): boolean {
  return (ON_DEMAND_KINDS as readonly string[]).includes(kind);
}

export function ecosystemItemContent(item: EcosystemScanItem): string {
  if ('content' in item) {
    return item.content ?? '';
  }
  return '';
}

export function estimateItemTokens(item: EcosystemScanItem): {
  readonly alwaysOnTokens: number;
  readonly onDemandTokens: number;
} {
  const text = ecosystemItemContent(item);
  const tokens = estimateTokens(text);
  if (
    (ALWAYS_ON_KINDS as readonly string[]).includes(item.entry.kind) &&
    (item.entry.kind !== 'rule' || item.alwaysApply !== false)
  ) {
    return { alwaysOnTokens: tokens, onDemandTokens: 0 };
  }
  if (isOnDemandKind(item.entry.kind) || item.entry.kind === 'rule') {
    return { alwaysOnTokens: 0, onDemandTokens: tokens };
  }
  return { alwaysOnTokens: 0, onDemandTokens: 0 };
}

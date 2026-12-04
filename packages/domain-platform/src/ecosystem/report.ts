// SPDX-License-Identifier: Apache-2.0
// Scan report, measures, and before/after purge comparison.

import { diffMinutes, parseIso, type Iso8601 } from '@ambrosio/kernel';

import { duplicateGroupByPath, findDuplicateGroups, type DuplicateGroup } from './duplicates';
import { estimateItemTokens, type EcosystemScanItem, type McpToolCapability } from './scan-model';

export interface EcosystemMeasures {
  readonly alwaysOnTokens: number;
  readonly ruleCount: number;
  readonly skillCount: number;
  readonly mcpServerCount: number;
  readonly exposedToolCount: number;
  readonly duplicateCount: number;
}

export interface ReportItemTokens {
  readonly path: string;
  readonly alwaysOnTokens: number;
  readonly onDemandTokens: number;
  readonly duplicateGroup: string | null;
}

export interface McpWriteServerReport {
  readonly path: string;
  readonly writeToolCount: number;
  readonly writeToolNames: readonly string[];
}

export interface UnusedItemReport {
  readonly path: string;
  readonly daysSinceUse: number;
}

export interface EcosystemScanReport {
  readonly items: readonly ReportItemTokens[];
  readonly duplicateGroups: readonly DuplicateGroup[];
  readonly mcpWriteServers: readonly McpWriteServerReport[];
  readonly mcpToolsUnknownPaths: readonly string[];
  readonly unused: readonly UnusedItemReport[];
  readonly usageUnknownPaths: readonly string[];
  readonly measures: EcosystemMeasures;
}

function elapsedWholeDays(now: Date, lastUsedAt: Iso8601): number | null {
  const parsed = parseIso(lastUsedAt);
  if (!parsed.ok) {
    return null;
  }
  return Math.floor(diffMinutes(now, parsed.value) / 1440);
}

function countsAsWriteCapability(capability: McpToolCapability): boolean {
  return capability === 'write' || capability === 'unknown';
}

function buildMeasures(
  items: readonly EcosystemScanItem[],
  duplicateGroups: readonly DuplicateGroup[],
  tokenByPath: ReadonlyMap<string, ReturnType<typeof estimateItemTokens>>,
): EcosystemMeasures {
  let alwaysOnTokens = 0;
  let ruleCount = 0;
  let skillCount = 0;
  let mcpServerCount = 0;
  let exposedToolCount = 0;

  for (const item of items) {
    const tokens = tokenByPath.get(item.entry.path) ?? estimateItemTokens(item);
    alwaysOnTokens += tokens.alwaysOnTokens;
    if (item.entry.kind === 'rule') {
      ruleCount += 1;
    }
    if (item.entry.kind === 'skill') {
      skillCount += 1;
    }
    if (item.entry.kind === 'mcp-server') {
      mcpServerCount += 1;
      exposedToolCount += item.mcpTools?.length ?? 0;
    }
  }

  return {
    alwaysOnTokens,
    ruleCount,
    skillCount,
    mcpServerCount,
    exposedToolCount,
    duplicateCount: duplicateGroups.length,
  };
}

export function buildScanReport(
  items: readonly EcosystemScanItem[],
  now: Date,
  unusedDays: number,
): EcosystemScanReport {
  const duplicateGroups = findDuplicateGroups(items);
  const groupByPath = duplicateGroupByPath(duplicateGroups);
  const tokenByPath = new Map<string, ReturnType<typeof estimateItemTokens>>();

  const reportItems: ReportItemTokens[] = [];
  for (const item of items) {
    const tokens = estimateItemTokens(item);
    tokenByPath.set(item.entry.path, tokens);
    reportItems.push({
      path: item.entry.path,
      alwaysOnTokens: tokens.alwaysOnTokens,
      onDemandTokens: tokens.onDemandTokens,
      duplicateGroup: groupByPath.get(item.entry.path) ?? null,
    });
  }

  const mcpWriteServers: McpWriteServerReport[] = [];
  const mcpToolsUnknownPaths: string[] = [];
  for (const item of items) {
    if (item.entry.kind !== 'mcp-server') {
      continue;
    }
    if (item.mcpTools === undefined) {
      mcpToolsUnknownPaths.push(item.entry.path);
      mcpWriteServers.push({
        path: item.entry.path,
        writeToolCount: 0,
        writeToolNames: [],
      });
      continue;
    }
    const writeTools = item.mcpTools.filter((tool) => countsAsWriteCapability(tool.capability));
    if (writeTools.length === 0) {
      continue;
    }
    mcpWriteServers.push({
      path: item.entry.path,
      writeToolCount: writeTools.length,
      writeToolNames: writeTools.map((tool) => tool.name),
    });
  }

  const unused: UnusedItemReport[] = [];
  const usageUnknownPaths: string[] = [];
  for (const item of items) {
    if (item.lastUsedAt === null) {
      usageUnknownPaths.push(item.entry.path);
      continue;
    }
    const days = elapsedWholeDays(now, item.lastUsedAt);
    if (days === null) {
      usageUnknownPaths.push(item.entry.path);
      continue;
    }
    if (days >= unusedDays) {
      unused.push({ path: item.entry.path, daysSinceUse: days });
    }
  }

  const measures = buildMeasures(items, duplicateGroups, tokenByPath);

  return {
    items: reportItems,
    duplicateGroups,
    mcpWriteServers,
    mcpToolsUnknownPaths,
    unused,
    usageUnknownPaths,
    measures,
  };
}

export interface MeasureDeltas {
  readonly alwaysOnTokens: number;
  readonly ruleCount: number;
  readonly skillCount: number;
  readonly mcpServerCount: number;
  readonly exposedToolCount: number;
  readonly duplicateCount: number;
}

export function compareMeasures(
  before: EcosystemMeasures,
  after: EcosystemMeasures,
): MeasureDeltas {
  return {
    alwaysOnTokens: after.alwaysOnTokens - before.alwaysOnTokens,
    ruleCount: after.ruleCount - before.ruleCount,
    skillCount: after.skillCount - before.skillCount,
    mcpServerCount: after.mcpServerCount - before.mcpServerCount,
    exposedToolCount: after.exposedToolCount - before.exposedToolCount,
    duplicateCount: after.duplicateCount - before.duplicateCount,
  };
}

export function serialiseScanReport(report: EcosystemScanReport): string {
  const payload = {
    items: report.items,
    duplicateGroups: report.duplicateGroups,
    mcpWriteServers: report.mcpWriteServers,
    mcpToolsUnknownPaths: report.mcpToolsUnknownPaths,
    unused: report.unused,
    usageUnknownPaths: report.usageUnknownPaths,
    measures: report.measures,
  };
  return JSON.stringify(payload);
}

// SPDX-License-Identifier: Apache-2.0
// Parse and render PR dependency markers from untrusted bodies.

import type { PrDependencyKind } from '@ambrosio/schemas';

export type BodyMarkerEdge = {
  readonly kind: 'merge_after' | 'deploy_after';
  readonly to: string;
  readonly environment: string | null;
  readonly source: 'body_marker';
  readonly status: 'open';
};

export type ParseDependencyMarkersResult = {
  readonly edges: readonly BodyMarkerEdge[];
  readonly invalid: readonly string[];
};

// Default chosen: deploy-after environment suffix is optional parentheses after the PR ref.
export const DEPLOY_AFTER_ENVIRONMENT_PATTERN = /\s+\(([a-zA-Z0-9._-]+)\)\s*$/;

const PR_REF_PATTERN = /^([^/\s]+)\/([^#\s]+)#([1-9][0-9]*)$/;

const TICKET_KEY_PATTERN = /[A-Z][A-Z0-9]+-\d+/g;

const MARKER_LINE_START = /^\s*(depends-on|deploy-after)\s*:\s*(.*)$/i;

function stripCodeFences(body: string): readonly string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const line of body.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      lines.push(line);
    }
  }
  return lines;
}

function parseRef(raw: string): { ref: string } | null {
  const match = PR_REF_PATTERN.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const owner = match[1];
  const repo = match[2];
  const number = match[3];
  if (owner === undefined || repo === undefined || number === undefined) {
    return null;
  }
  return { ref: `${owner}/${repo}#${number}` };
}

function markerKey(edge: BodyMarkerEdge): string {
  return `${edge.kind}|${edge.to}|${edge.environment ?? ''}`;
}

export function parseDependencyMarkers(
  body: string,
  selfRef?: string,
): ParseDependencyMarkersResult {
  const edges: BodyMarkerEdge[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const line of stripCodeFences(body)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const markerMatch = MARKER_LINE_START.exec(line);
    if (markerMatch === null) {
      continue;
    }
    const keyToken = markerMatch[1];
    const remainder = markerMatch[2];
    if (keyToken === undefined || remainder === undefined) {
      continue;
    }
    const normalizedKey = keyToken.toLowerCase();
    let environment: string | null = null;
    let refText = remainder.trim();
    if (normalizedKey === 'deploy-after') {
      const envMatch = DEPLOY_AFTER_ENVIRONMENT_PATTERN.exec(refText);
      if (envMatch !== null) {
        environment = envMatch[1] ?? null;
        refText = refText.slice(0, envMatch.index).trim();
      }
    }
    const parsed = parseRef(refText);
    if (parsed === null) {
      invalid.push(trimmed);
      continue;
    }
    if (selfRef !== undefined && parsed.ref === selfRef) {
      invalid.push(trimmed);
      continue;
    }
    const kind: BodyMarkerEdge['kind'] =
      normalizedKey === 'depends-on' ? 'merge_after' : 'deploy_after';
    const edge: BodyMarkerEdge = {
      kind,
      to: parsed.ref,
      environment,
      source: 'body_marker',
      status: 'open',
    };
    const dedupe = markerKey(edge);
    if (seen.has(dedupe)) {
      continue;
    }
    seen.add(dedupe);
    edges.push(edge);
  }

  return { edges, invalid };
}

export function renderDependencyMarkers(edges: readonly BodyMarkerEdge[]): string {
  const lines = edges.map((edge) => {
    const label = edge.kind === 'merge_after' ? 'Depends-On' : 'Deploy-After';
    const envSuffix =
      edge.kind === 'deploy_after' && edge.environment !== null && edge.environment.length > 0
        ? ` (${edge.environment})`
        : '';
    return `${label}: ${edge.to}${envSuffix}`;
  });
  return lines.join('\n');
}

export function extractTicketKeys(title: string, branch: string, body: string): readonly string[] {
  const found = new Set<string>();
  for (const text of [title, branch, body]) {
    const matches = text.match(TICKET_KEY_PATTERN);
    if (matches !== null) {
      for (const match of matches) {
        found.add(match);
      }
    }
  }
  return [...found].sort();
}

export type MarkerDependencyKind = Extract<PrDependencyKind, 'merge_after' | 'deploy_after'>;

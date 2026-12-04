// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { extractTicketKeys, parseDependencyMarkers, renderDependencyMarkers } from './markers';

describe('parseDependencyMarkers', () => {
  it('parses Depends-On and Deploy-After lines into body_marker edges', () => {
    const body = ['Depends-On: acme/base#1', 'Deploy-After: acme/data-service#45 (prod)'].join(
      '\n',
    );
    const result = parseDependencyMarkers(body);
    expect(result.invalid).toEqual([]);
    expect(result.edges).toEqual([
      {
        kind: 'merge_after',
        to: 'acme/base#1',
        environment: null,
        source: 'body_marker',
        status: 'open',
      },
      {
        kind: 'deploy_after',
        to: 'acme/data-service#45',
        environment: 'prod',
        source: 'body_marker',
        status: 'open',
      },
    ]);
  });

  it('ignores fenced markers and reports malformed refs and self references', () => {
    const body = [
      'Depends-On: acme/self#9',
      '```',
      'Depends-On: acme/hidden#1',
      '```',
      'Depends-On: not-a-ref',
      'Deploy-After: acme/self#9 (prod)',
    ].join('\n');
    const result = parseDependencyMarkers(body, 'acme/self#9');
    expect(result.edges).toEqual([]);
    expect(result.invalid.length).toBe(3);
  });

  it('round-trips rendered markers and extracts sorted ticket keys', () => {
    const edges = [
      {
        kind: 'merge_after' as const,
        to: 'acme/monolith#10',
        environment: null,
        source: 'body_marker' as const,
        status: 'open' as const,
      },
      {
        kind: 'deploy_after' as const,
        to: 'acme/data-service#45',
        environment: 'prod',
        source: 'body_marker' as const,
        status: 'open' as const,
      },
    ];
    const rendered = renderDependencyMarkers(edges);
    expect(parseDependencyMarkers(rendered).edges).toEqual(edges);
    expect(
      extractTicketKeys('[DEMO-2] title', 'feature/OPS-100-fix', 'See PROJ-9 in body'),
    ).toEqual(['DEMO-2', 'OPS-100', 'PROJ-9']);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import type { ApiRoute } from '../session';
import { toFastifyPath } from '../workspace-prefix';
import {
  CreateBrainMountRequest,
  FEDERATION_ROUTES,
  ADMISSION_ROUTES,
  PROJECTS_V2_ROUTES,
  PutProjectBrainsRequest,
  TRANSFER_BOOK_ROUTES,
} from './projects-v2';
import {
  COLLAB_ROUTES,
  EVAL_ROUTES,
  GoldenQuestionViewSchema,
  LOCAL_MODEL_ROUTES,
  ProbeLocalRuntimeRequest,
  PutSignalConnectorRequest,
  RegisterLoraAdapterRequest,
  SIGNAL_ROUTES,
} from './platform-v2';
import { DREAM_ROUTES, LIBRARY_ROUTES, TRUTH_ROUTES } from './knowledge-v2';
import { COCKPIT_ROUTES, EGM_ROUTES, HARNESS_ROUTES, HOVER_ROUTES } from './work-v2';

const NEW_TABLES = [
  ['projects', PROJECTS_V2_ROUTES],
  ['federation', FEDERATION_ROUTES],
  ['admission', ADMISSION_ROUTES],
  ['transfer books', TRANSFER_BOOK_ROUTES],
  ['collab', COLLAB_ROUTES],
  ['eval', EVAL_ROUTES],
  ['local models', LOCAL_MODEL_ROUTES],
  ['signals', SIGNAL_ROUTES],
] as const;

describe('project and platform v2 route tables', () => {
  it('declare each method and path once, also against the other v2 tables', () => {
    const tables = [
      ...NEW_TABLES.map(([, table]) => table),
      TRUTH_ROUTES,
      DREAM_ROUTES,
      LIBRARY_ROUTES,
      COCKPIT_ROUTES,
      EGM_ROUTES,
      HARNESS_ROUTES,
      HOVER_ROUTES,
    ];
    const keys = tables.flatMap((table) =>
      table.map((entry) => `${entry.method} ${toFastifyPath(entry.path)}`),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(NEW_TABLES)('keep every %s path unprefixed with {param} placeholders', (_name, table) => {
    for (const entry of table) {
      expect(entry.path.startsWith('/')).toBe(true);
      expect(entry.path.startsWith('/api')).toBe(false);
      expect(entry.path).not.toMatch(/:[a-zA-Z]/);
    }
  });

  it('bind the guarded actions to their approval vocabulary', () => {
    const approvals: Record<string, unknown> = {};
    for (const [, table] of NEW_TABLES) {
      for (const entry of table as readonly ApiRoute[]) {
        if (entry.approvalAction !== undefined) {
          approvals[`${entry.method} ${entry.path}`] = entry.approvalAction;
        }
      }
    }
    expect(approvals).toEqual({
      'POST /brain/promote': 'brain.promote',
      'POST /transfer-books/{id}/inject': 'brain.promote',
      'PUT /collab/rooms/{id}/acl': 'collab.acl.update',
    });
  });

  it('mark the signal card stream as server-sent events', () => {
    expect(SIGNAL_ROUTES.find((entry) => entry.path === '/signals/events')).toMatchObject({
      method: 'GET',
      sse: true,
    });
  });

  it('reject a routing envelope or a signing key supplied by the client', () => {
    expect(
      Value.Check(PutProjectBrainsRequest, { mode: 'single_team', bindings: [], envelope: {} }),
    ).toBe(false);
    expect(Value.Check(PutProjectBrainsRequest, { mode: 'single_team', bindings: [] })).toBe(true);
    const mount = { scope: 'team:alpha', url: 'https://brain.example.org', mode: 'read_write' };
    expect(Value.Check(CreateBrainMountRequest, mount)).toBe(true);
    expect(Value.Check(CreateBrainMountRequest, { ...mount, hmacKey: 'x' })).toBe(false);
  });

  it('accept only literal loopback hosts for runtime probes', () => {
    const probe = { runtime: 'ollama', port: 11434 };
    expect(Value.Check(ProbeLocalRuntimeRequest, { ...probe, host: '127.0.0.1' })).toBe(true);
    expect(Value.Check(ProbeLocalRuntimeRequest, { ...probe, host: '::1' })).toBe(true);
    expect(Value.Check(ProbeLocalRuntimeRequest, { ...probe, host: '127.0.0.256' })).toBe(false);
    expect(Value.Check(ProbeLocalRuntimeRequest, { ...probe, host: 'localhost' })).toBe(false);
  });

  it('limit adapters to the three permitted jobs and keychain references', () => {
    const sha = `sha256:${'a'.repeat(64)}`;
    const adapter = {
      baseModelId: 'base',
      permittedJob: 'ste100-extractive-summary',
      corpusKind: 'behaviour',
      osiLicense: 'Apache-2.0',
      adapterSha256: sha,
      trainingSplitCutoffAt: '2026-03-28T12:00:00.000Z',
      provenanceHash: sha,
    };
    expect(Value.Check(RegisterLoraAdapterRequest, adapter)).toBe(true);
    expect(Value.Check(RegisterLoraAdapterRequest, { ...adapter, permittedJob: 'judge' })).toBe(
      false,
    );
    expect(
      Value.Check(PutSignalConnectorRequest, { enabled: true, credentialRef: 'keychain:a/b' }),
    ).toBe(true);
    expect(Value.Check(PutSignalConnectorRequest, { enabled: true, credentialRef: 'plain' })).toBe(
      false,
    );
  });

  it('omit the canary string from golden question views', () => {
    expect(Object.keys(GoldenQuestionViewSchema.properties)).not.toContain('canary');
  });
});

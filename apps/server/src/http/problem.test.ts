// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { Type } from '@sinclair/typebox';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyInstance } from 'fastify';

import { appError, ERROR_CODES } from '@ambrosio/kernel';
import { ProblemDetailsSchema, validate } from '@ambrosio/schemas';

import {
  APPROVAL_ERROR_SOURCE,
  markApprovalError,
  PROBLEM_STATUS,
  problemInstance,
  redactSensitive,
  registerProblemHandler,
  toProblem,
} from './problem.js';

function buildProblemApp(register: (app: FastifyInstance) => void): FastifyInstance {
  const app = Fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.addHook('onRequest', (request, _reply, done) => {
    (request as typeof request & { requestId: string }).requestId = 'req-handler';
    done();
  });
  registerProblemHandler(app);
  register(app);
  return app;
}

describe('PROBLEM_STATUS and toProblem', () => {
  it('maps approval_required to 409 and approval_invalid to 403', () => {
    expect(PROBLEM_STATUS.approval_required).toBe(409);
    expect(PROBLEM_STATUS.approval_invalid).toBe(403);
    expect(toProblem(appError('approval_required', 'need token'), 'req-1').status).toBe(409);
    expect(toProblem(appError('approval_invalid', 'bad token'), 'req-1').status).toBe(403);
  });

  it('assigns an HTTP status to every kernel error code', () => {
    for (const code of ERROR_CODES) {
      expect(PROBLEM_STATUS[code]).toBeTypeOf('number');
      const problem = toProblem(appError(code, 'message'), 'req-2');
      expect(problem.status).toBe(PROBLEM_STATUS[code]);
      expect(problem.code).toBe(code);
      expect(problem.instance).toBe(problemInstance('req-2'));
    }
  });

  it('maps each appended error code to its status and title', () => {
    const expected = [
      ['base_revision_changed', 409, 'Base revision changed'],
      ['payload_hash_mismatch', 409, 'Payload hash mismatch'],
      ['ground_truth_changed', 409, 'Ground truth changed'],
      ['changeset_pending', 409, 'Changeset pending'],
      ['unsupported_in_none_mode', 422, 'Unsupported when no ticket provider is configured'],
      ['workspace_mismatch', 403, 'Workspace mismatch'],
    ] as const;
    for (const [code, status, title] of expected) {
      expect(PROBLEM_STATUS[code]).toBe(status);
      const problem = toProblem(appError(code, 'message'), 'req-new');
      expect(problem.status).toBe(status);
      expect(problem.title).toBe(title);
      expect(problem.code).toBe(code);
      expect(problem.type).toBe(`https://ambrosio.local/problems/${code}`);
    }
  });

  it('produces bodies that conform to the shared problem details schema for every code', () => {
    for (const code of ERROR_CODES) {
      const problem = toProblem(appError(code, 'message', { field: 'value' }), 'req-schema');
      expect(validate(ProblemDetailsSchema, problem).ok).toBe(true);
    }
  });

  it('maps a thrown plain Error to 500 invariant_violated without stack or cause in the body', async () => {
    const app = buildProblemApp((instance) => {
      instance.get('/boom', () => {
        throw new Error('boom', { cause: new Error('inner-cause') });
      });
    });
    const response = await app.inject({ method: 'GET', url: '/boom' });
    expect(response.statusCode).toBe(500);
    const body = response.json<Record<string, unknown>>();
    expect(body['code']).toBe('invariant_violated');
    expect(response.body).not.toContain('boom');
    expect(response.body).not.toContain('inner-cause');
    expect(response.body).not.toContain('stack');
    expect(validate(ProblemDetailsSchema, body).ok).toBe(true);
    await app.close();
  });

  it('maps a body schema violation to 400 validation_failed with instance paths', async () => {
    const app = buildProblemApp((instance) => {
      instance.post('/typed', { schema: { body: Type.Object({ name: Type.String() }) } }, () => ({
        ok: true,
      }));
    });
    const response = await app.inject({
      method: 'POST',
      url: '/typed',
      payload: { name: { nested: true } },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<Record<string, unknown>>();
    expect(body['code']).toBe('validation_failed');
    expect(body['details']).toEqual({ paths: ['/name'] });
    expect(validate(ProblemDetailsSchema, body).ok).toBe(true);
    await app.close();
  });

  it('maps malformed JSON to 400 and an unsupported content type to 415', async () => {
    const app = buildProblemApp((instance) => {
      instance.post('/typed', () => ({ ok: true }));
    });
    const malformed = await app.inject({
      method: 'POST',
      url: '/typed',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: 'validation_failed' });

    const unsupported = await app.inject({
      method: 'POST',
      url: '/typed',
      headers: { 'content-type': 'application/x-unknown' },
      payload: 'data',
    });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json()).toMatchObject({ code: 'unsupported' });
    await app.close();
  });

  it('redacts token-like strings in details', () => {
    const problem = toProblem(
      appError('validation_failed', 'bad', {
        note: 'Bearer abcdefghijklmnop',
        nested: { apiKey: 'secret-value-here' },
      }),
      'req-4',
    );
    expect(JSON.stringify(problem.details)).toContain('[REDACTED:');
    expect(JSON.stringify(problem.details)).not.toContain('abcdefghijklmnop');
  });

  it('remaps approval-marked stale and approval_used to 403 approval_invalid', () => {
    const stale = markApprovalError(appError('stale', 'approval payload changed'));
    const used = markApprovalError(appError('approval_used', 'already consumed'));
    expect(stale.details?.['source']).toBe(APPROVAL_ERROR_SOURCE);
    expect(toProblem(stale, 'req-5').status).toBe(403);
    expect(toProblem(stale, 'req-5').code).toBe('approval_invalid');
    expect(toProblem(used, 'req-6').status).toBe(403);
    expect(toProblem(used, 'req-6').code).toBe('approval_invalid');
  });

  it('keeps unrelated stale at 409 stale', () => {
    const stale = appError('stale', 'plan out of date');
    const problem = toProblem(stale, 'req-7');
    expect(problem.status).toBe(409);
    expect(problem.code).toBe('stale');
  });
});

describe('redactSensitive', () => {
  it('scrubs bearer-shaped substrings', () => {
    const redacted = redactSensitive('prefix Bearer abcdefgh suffix') as string;
    expect(redacted).not.toContain('abcdefgh');
  });
});

describe('markApprovalError', () => {
  it('records the approval source marker', () => {
    const marked = markApprovalError(appError('approval_used', 'used'));
    expect(marked.details?.['source']).toBe(APPROVAL_ERROR_SOURCE);
  });
});

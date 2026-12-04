// SPDX-License-Identifier: Apache-2.0

import { appError, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { inEvalTx } from './eval-uow';
import type { EvalTx, EvalUnitOfWork } from './ports/eval';
import { FakeEvalUnitOfWork } from './testing/fake-uow';

class RollbackRecordingUow implements EvalUnitOfWork {
  committed = 0;
  rolledBack = 0;

  async run<T>(fn: (tx: EvalTx) => Promise<T>): Promise<T> {
    try {
      const value = await fn({ __brand: 'Tx', __evalRole: 'eval' });
      this.committed += 1;
      return value;
    } catch (error) {
      this.rolledBack += 1;
      throw error;
    }
  }
}

describe('eval transactions', () => {
  it('commits when the callback returns an ok result', async () => {
    const uow = new RollbackRecordingUow();
    const result = await inEvalTx(uow, () => Promise.resolve(ok(5)));
    expect(result).toEqual({ ok: true, value: 5 });
    expect(uow.committed).toBe(1);
  });

  it('rolls back and returns the failure when the callback returns an error result', async () => {
    const uow = new RollbackRecordingUow();
    const result = await inEvalTx(uow, () =>
      Promise.resolve(err(appError('conflict', 'stale_epoch'))),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(uow.rolledBack).toBe(1);
    expect(uow.committed).toBe(0);
  });

  it('lets a thrown programmer error propagate unchanged', async () => {
    const uow = new FakeEvalUnitOfWork();
    await expect(inEvalTx(uow, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(uow.openTransactions).toBe(0);
  });
});

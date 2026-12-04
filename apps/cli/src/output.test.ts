// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError } from '@ambrosio/kernel';

import { createOutput, renderTable } from './output.js';

const esc = String.fromCharCode(0x1b);

describe('createOutput', () => {
  it('in json mode writes exactly one JSON document to stdout for success', () => {
    const out: string[] = [];
    const errBuf: string[] = [];
    const output = createOutput({
      json: true,
      stdout: { write: (c) => void out.push(c) },
      stderr: { write: (c) => void errBuf.push(c) },
      isTty: true,
      noColor: false,
    });
    output.success({ a: 1 }, () => 'human');
    expect(out.join('').trim()).toBe(JSON.stringify({ a: 1 }));
    expect(out.filter((c) => c.includes('\n')).length).toBeLessThanOrEqual(1);
    expect(errBuf.join('')).toBe('');
  });

  it('in json mode failure writes one ProblemDetails-shaped document without a cause field', () => {
    const out: string[] = [];
    const errBuf: string[] = [];
    const output = createOutput({
      json: true,
      stdout: { write: (c) => void out.push(c) },
      stderr: { write: (c) => void errBuf.push(c) },
      isTty: true,
      noColor: false,
    });
    output.failure(
      appError('not_found', 'gone', {
        status: 404,
        cause: new Error('internal'),
      }),
    );
    const doc = JSON.parse(errBuf.join('').trim()) as Record<string, unknown>;
    expect(doc['code']).toBe('not_found');
    expect(doc['status']).toBe(404);
    expect('cause' in doc).toBe(false);
    expect(out.join('')).toBe('');
  });

  it('in json mode failure redacts token-like strings nested inside details', () => {
    const errBuf: string[] = [];
    const output = createOutput({
      json: true,
      stdout: { write: (): void => {} },
      stderr: { write: (c) => void errBuf.push(c) },
      isTty: true,
      noColor: false,
    });
    output.failure(
      appError('forbidden', 'denied', {
        status: 403,
        path: 'Authorization: Bearer abcdefghijklmnop',
        nested: { items: ['Bearer abcdefghijklmnop'] },
      }),
    );
    const text = errBuf.join('');
    expect(text).not.toContain('abcdefghijklmnop');
    expect(text).toContain('[REDACTED:');
    const doc = JSON.parse(text.trim()) as { status?: number };
    expect(doc.status).toBe(403);
  });

  it('in human mode prints error[code] to stderr and redacts token-like content', () => {
    const out: string[] = [];
    const errBuf: string[] = [];
    const output = createOutput({
      json: false,
      stdout: { write: (c) => void out.push(c) },
      stderr: { write: (c) => void errBuf.push(c) },
      isTty: true,
      noColor: false,
    });
    const msg = 'Authorization: Bearer abcdefghijklmnop';
    output.failure(appError('forbidden', msg));
    const combined = errBuf.join('');
    expect(combined).toContain('error[forbidden]:');
    expect(combined).not.toContain('abcdefghijklmnop');
    expect(combined).toContain('[REDACTED:');
  });

  it('in human mode prints details.hint on a second line after redaction', () => {
    const out: string[] = [];
    const errBuf: string[] = [];
    const output = createOutput({
      json: false,
      stdout: { write: (c) => void out.push(c) },
      stderr: { write: (c) => void errBuf.push(c) },
      isTty: true,
      noColor: false,
    });
    output.failure(
      appError('unavailable', 'down', {
        hint: 'is the server running? try `ambrosio up`',
      }),
    );
    const combined = errBuf.join('');
    expect(combined).toContain('error[unavailable]:');
    expect(combined).toContain('hint:');
    expect(combined).toContain('ambrosio up');
  });

  it('in json mode writes null for undefined success data', () => {
    const out: string[] = [];
    const output = createOutput({
      json: true,
      stdout: { write: (c) => void out.push(c) },
      stderr: { write: (): void => {} },
      isTty: false,
      noColor: false,
    });
    output.success(undefined, () => 'human');
    expect(out.join('')).toBe('null\n');
  });

  it('exposes useColor only when stdout is a TTY and NO_COLOR is unset', () => {
    const sink = { write: (): void => {} };
    const mk = (isTty: boolean, noColor: boolean): boolean =>
      createOutput({ json: false, stdout: sink, stderr: sink, isTty, noColor }).useColor;
    expect(mk(true, false)).toBe(true);
    expect(mk(true, true)).toBe(false);
    expect(mk(false, false)).toBe(false);
  });
});

describe('renderTable', () => {
  it('emits no ANSI escapes when colour is off', () => {
    const rows = [{ k: 'v' }];
    expect(renderTable(rows, [{ header: 'Col', key: 'k' }])).not.toContain(`${esc}[`);
    expect(renderTable(rows, [{ header: 'Col', key: 'k' }], { useColor: false })).not.toContain(
      `${esc}[`,
    );
  });

  it('pads a coloured header to the same visible width as the plain header', () => {
    const rows = [{ k: 'longer value', n: 'x' }];
    const columns = [
      { header: 'Col', key: 'k' as const },
      { header: 'N', key: 'n' as const },
    ];
    const plain = renderTable(rows, columns);
    const coloured = renderTable(rows, columns, { useColor: true });
    expect(coloured).toContain(`${esc}[1m`);
    expect(coloured.split('\n')[0]?.replace(new RegExp(`${esc}\\[[0-9;]*m`, 'g'), '')).toBe(
      plain.split('\n')[0],
    );
  });

  it('aligns columns whose cells contain an escaped pipe', () => {
    const rows = [{ k: 'a|b', n: 'x' }];
    const table = renderTable(rows, [
      { header: 'K', key: 'k' },
      { header: 'N', key: 'n' },
    ]);
    const lines = table.split('\n');
    expect(lines[0]).toBe('K    | N');
    expect(lines[2]).toBe('a\\|b | x');
    expect(lines[1]?.length).toBe(lines[2]?.length);
  });
});

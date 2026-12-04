// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { structureCounts } from '@ambrosio/domain-knowledge';
import { appError, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import {
  FsConvertedMarkdownStore,
  FsSourceFileEraser,
  LocalDocumentConverter,
} from './converters.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

const SOURCE_ID = '0b9f6c1e-3c1f-4c55-9d6a-3f1e2a7b8c90';

let workDir = '';

beforeEach(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'converters-test-'));
});

afterEach(async () => {
  runProcessMock.mockReset();
  vi.unstubAllGlobals();
  await rm(workDir, { recursive: true, force: true });
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const config = {
  timeoutMs: 5_000,
  maxOutputBytes: 1_000_000,
  countStructure: structureCounts,
};

describe('LocalDocumentConverter', () => {
  it('normalises line endings of Markdown to line feeds', async () => {
    const converter = new LocalDocumentConverter(config);
    const result = await converter.convert({
      bytes: encode('# Title\r\nbody\rend'),
      mediaType: 'text/markdown',
    });
    expect(result.ok && result.value.markdown).toBe('# Title\nbody\nend');
  });

  it('removes scripts, frames and event handlers from HTML without any network call', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const converter = new LocalDocumentConverter(config);
    const html =
      '<h1 onclick="steal()">Plan</h1><script>alert(1)</script><iframe src="https://x.example/a"></iframe>' +
      '<style>p{color:red}</style><p onload="bad()">Hello <img src="https://x.example/i.png" alt="logo"></p>';
    const result = await converter.convert({ bytes: encode(html), mediaType: 'text/html' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.markdown).toContain('# Plan');
    expect(result.value.markdown).toContain('Hello');
    expect(result.value.markdown).not.toMatch(/alert|iframe|onclick|onload|color:red|steal/);
    expect(result.value.markdown).toContain('https://x.example/i.png');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps subtitle timestamps verbatim', async () => {
    const converter = new LocalDocumentConverter(config);
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nAnna: hello\n';
    const result = await converter.convert({ bytes: encode(vtt), mediaType: 'text/vtt' });
    expect(result.ok && result.value.markdown).toBe(vtt);
    expect(result.ok && result.value.rawStructure.timecodes).toBeGreaterThan(0);
  });

  it('rejects invalid UTF-8 text as validation_failed', async () => {
    const converter = new LocalDocumentConverter(config);
    const result = await converter.convert({
      bytes: new Uint8Array([0x68, 0xff, 0xfe]),
      mediaType: 'text/plain',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns unsupported for a PDF when no converter is configured', async () => {
    const converter = new LocalDocumentConverter(config);
    const result = await converter.convert({ bytes: encode('%PDF'), mediaType: 'application/pdf' });
    expect(!result.ok && result.error.code).toBe('unsupported');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('returns unsupported for a relative converter path', async () => {
    const converter = new LocalDocumentConverter({ ...config, markItDownPath: 'markitdown' });
    const result = await converter.convert({ bytes: encode('%PDF'), mediaType: 'application/pdf' });
    expect(!result.ok && result.error.code).toBe('unsupported');
  });

  it('returns unsupported for an unknown media type', async () => {
    const converter = new LocalDocumentConverter(config);
    const result = await converter.convert({ bytes: encode('x'), mediaType: 'image/png' });
    expect(!result.ok && result.error.code).toBe('unsupported');
  });

  it('runs the configured converter with the input path as its only argument', async () => {
    const tool = path.join(workDir, 'markitdown');
    await writeFile(tool, '#!/bin/sh\n', { mode: 0o700 });
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: '# From PDF\r\ntext\r\n', stderr: '', durationMs: 1 }),
    );
    const converter = new LocalDocumentConverter({ ...config, markItDownPath: tool });
    const result = await converter.convert({ bytes: encode('%PDF'), mediaType: 'application/pdf' });
    expect(result.ok && result.value.markdown).toBe('# From PDF\ntext\n');
    const spec = runProcessMock.mock.calls[0]?.[0];
    expect(spec?.command).toBe(tool);
    expect(spec?.args).toHaveLength(1);
    expect(spec?.args[0]).toMatch(/input\.pdf$/);
    expect(spec?.timeoutMs).toBe(5_000);
  });

  it('fails when the converter produces no text', async () => {
    const tool = path.join(workDir, 'markitdown');
    await writeFile(tool, '#!/bin/sh\n', { mode: 0o700 });
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: '  \n', stderr: '', durationMs: 1 }),
    );
    const converter = new LocalDocumentConverter({ ...config, markItDownPath: tool });
    const result = await converter.convert({ bytes: encode('%PDF'), mediaType: 'application/pdf' });
    expect(!result.ok && result.error.code).toBe('external_failed');
  });

  it('propagates a converter timeout', async () => {
    const tool = path.join(workDir, 'docling');
    await writeFile(tool, '#!/bin/sh\n', { mode: 0o700 });
    runProcessMock.mockResolvedValue(err(appError('timeout', 'Process timed out')));
    const converter = new LocalDocumentConverter({ ...config, doclingPath: tool });
    const result = await converter.convert({
      bytes: encode('PK'),
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(!result.ok && result.error.code).toBe('timeout');
  });
});

describe('FsConvertedMarkdownStore', () => {
  it('round-trips markdown with owner-only mode and returns the prefixed hash', async () => {
    const store = new FsConvertedMarkdownStore(workDir);
    const put = await store.put(SOURCE_ID, '# Notes\n');
    expect(put.ok && put.value.sha256).toBe(`sha256:${sha256Hex('# Notes\n')}`);
    const info = await stat(path.join(workDir, 'sources', `${SOURCE_ID}.md`));
    expect(info.mode & 0o777).toBe(0o600);
    const got = await store.get(SOURCE_ID);
    expect(got.ok && got.value).toBe('# Notes\n');
  });

  it('returns null for an unknown source id', async () => {
    const store = new FsConvertedMarkdownStore(workDir);
    const got = await store.get('11111111-1111-4111-8111-111111111111');
    expect(got.ok && got.value).toBeNull();
  });

  it('rejects a non-UUID id without writing anything', async () => {
    const store = new FsConvertedMarkdownStore(workDir);
    const put = await store.put('../escape', 'x');
    expect(!put.ok && put.error.code).toBe('validation_failed');
    expect(await readdir(workDir)).toEqual([]);
    const got = await store.get('../escape');
    expect(!got.ok && got.error.code).toBe('validation_failed');
  });
});

describe('FsSourceFileEraser', () => {
  it('removes the snapshot and converted markdown and tolerates missing files', async () => {
    const store = new FsConvertedMarkdownStore(workDir);
    await store.put(SOURCE_ID, 'text');
    await writeFile(path.join(workDir, 'sources', SOURCE_ID), 'bytes');
    const eraser = new FsSourceFileEraser(workDir);
    expect((await eraser.erase(SOURCE_ID)).ok).toBe(true);
    expect(await readdir(path.join(workDir, 'sources'))).toEqual([]);
    expect((await eraser.erase(SOURCE_ID)).ok).toBe(true);
  });

  it('rejects an id that is not a UUID', async () => {
    const eraser = new FsSourceFileEraser(workDir);
    const result = await eraser.erase('../../etc');
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

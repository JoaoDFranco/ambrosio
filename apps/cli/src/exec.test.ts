// SPDX-License-Identifier: Apache-2.0
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createCliExec, runCliExec } from './exec.js';

describe('createCliExec', () => {
  it('streams stdinFilePath bytes into the child process', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'amb-exec-stdin-'));
    const payloadPath = path.join(dir, 'payload.txt');
    await writeFile(payloadPath, 'hello-restore', 'utf8');
    const exec = createCliExec();
    const result = await exec({
      command: process.execPath,
      args: [
        '-e',
        "let s='';process.stdin.on('data',(c)=>{s+=c});process.stdin.on('end',()=>{process.stdout.write(s)})",
      ],
      cwd: dir,
      timeoutMs: 10_000,
      maxBufferBytes: 1024,
      stdinFilePath: payloadPath,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exitCode).toBe(0);
      expect(result.value.stdout).toBe('hello-restore');
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('streams stdinFileDescriptor bytes into the child process', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'amb-exec-stdin-fd-'));
    const payloadPath = path.join(dir, 'payload-fd.txt');
    await writeFile(payloadPath, 'hello-fd', 'utf8');
    const handle = await open(payloadPath, constants.O_RDONLY);
    const exec = createCliExec();
    const result = await exec({
      command: process.execPath,
      args: [
        '-e',
        "let s='';process.stdin.on('data',(c)=>{s+=c});process.stdin.on('end',()=>{process.stdout.write(s)})",
      ],
      cwd: dir,
      timeoutMs: 10_000,
      maxBufferBytes: 1024,
      stdinFileDescriptor: handle.fd,
    });
    await handle.close();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exitCode).toBe(0);
      expect(result.value.stdout).toBe('hello-fd');
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects stdinFilePath and stdinFileDescriptor together', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'amb-exec-stdin-both-'));
    const result = await runCliExec({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: dir,
      timeoutMs: 10_000,
      maxBufferBytes: 1024,
      stdinFilePath: path.join(dir, 'missing'),
      stdinFileDescriptor: 3,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    await rm(dir, { recursive: true, force: true });
  });
});

// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Clock } from '@ambrosio/kernel';
import { sha256Hex } from '@ambrosio/kernel';
import { HOME_DIR_MODE, HOME_FILE_MODE } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  ARCHIVE_MANIFEST_NAME,
  ENCRYPTED_ARCHIVE_MAGIC,
  createArchive,
  extractArchive,
  timestampedArchiveName,
  verifyArchive,
  type ArchiveEntry,
  type ArchiveManifest,
} from './archive.js';

class FixedClock implements Clock {
  private readonly instant: Date;

  constructor(instant: Date) {
    this.instant = instant;
  }

  now(): Date {
    return this.instant;
  }
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function keyFromSeed(seed: string): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_value, index) => seed.charCodeAt(index % seed.length));
}

function manifestEntry(relativePath: string, data: string): ArchiveEntry {
  const bytes = Buffer.from(data, 'utf8');
  return {
    path: relativePath,
    size: bytes.length,
    mode: HOME_FILE_MODE,
    contentHash: `sha256:${sha256Hex(bytes)}`,
  };
}

function buildManifest(entries: ArchiveEntry[], clock: FixedClock): ArchiveManifest {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    formatVersion: 1,
    createdAt: clock.now().toISOString(),
    entries: sorted,
  };
}

function writeOctalField(header: Buffer, value: number, offset: number, length: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length);
}

function checksumHeader(header: Buffer): void {
  header.write('        ', 148, 8);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) {
    sum += header[index] ?? 0;
  }
  writeOctalField(header, sum, 148, 8);
}

function tarRecord(
  name: string,
  content: Buffer,
  options?: { readonly typeFlag?: string; readonly linkname?: string },
): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, 100);
  writeOctalField(header, content.length, 124, 12);
  writeOctalField(header, 0o644, 100, 8);
  writeOctalField(header, 0, 108, 8);
  writeOctalField(header, 0, 116, 8);
  writeOctalField(header, Math.ceil(content.length / 512), 136, 12);
  header.write(options?.typeFlag ?? '0', 156, 1);
  if (options?.linkname !== undefined) {
    header.write(options.linkname.slice(0, 100), 157, 100);
  }
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  checksumHeader(header);
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(body);
  return Buffer.concat([header, body]);
}

function packTarBuffer(
  specs: ReadonlyArray<{
    readonly name: string;
    readonly data: Buffer;
    readonly typeFlag?: string;
    readonly linkname?: string;
  }>,
): Buffer {
  const records = specs.map((spec) =>
    tarRecord(spec.name, spec.data, {
      typeFlag: spec.typeFlag,
      linkname: spec.linkname,
    }),
  );
  records.push(Buffer.alloc(1024));
  return Buffer.concat(records);
}

async function writePlainTarArchive(
  archiveFile: string,
  manifest: ArchiveManifest,
  fileEntries: ReadonlyArray<{ readonly path: string; readonly data: string }>,
): Promise<void> {
  const specs = fileEntries.map((entry) => ({
    name: entry.path,
    data: Buffer.from(entry.data, 'utf8'),
  }));
  specs.push({
    name: ARCHIVE_MANIFEST_NAME,
    data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
  });
  const tarBytes = packTarBuffer(specs);
  await writeFile(archiveFile, tarBytes, { mode: HOME_FILE_MODE });
}

describe('createArchive and extractArchive', () => {
  it('restore every file byte for byte and manifest hashes match', async () => {
    const sourceRoot = await tempDir('amb-src-');
    const targetRoot = await tempDir('amb-dst-');
    await writeFile(path.join(sourceRoot, 'alpha.txt'), 'alpha-bytes', { mode: HOME_FILE_MODE });
    const nestedDir = path.join(sourceRoot, 'nested');
    await import('node:fs/promises').then((fs) =>
      fs.mkdir(nestedDir, { recursive: true, mode: HOME_DIR_MODE }),
    );
    await writeFile(path.join(nestedDir, 'beta.txt'), 'beta-bytes', { mode: HOME_FILE_MODE });
    const archiveFile = path.join(sourceRoot, 'out.tar');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const created = await createArchive({
      sourceRoot,
      entries: ['alpha.txt', 'nested/beta.txt'],
      outFile: archiveFile,
      clock,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.createdAt).toBe('2026-01-02T03:04:05.000Z');
    expect(created.value.entries.map((entry) => entry.path)).toEqual([
      'alpha.txt',
      'nested/beta.txt',
    ]);
    for (const entry of created.value.entries) {
      expect(entry.contentHash.startsWith('sha256:')).toBe(true);
      expect(entry.mode).toBe(HOME_FILE_MODE);
    }
    const archiveStat = await stat(archiveFile);
    expect(archiveStat.mode & 0o777).toBe(HOME_FILE_MODE);

    const extracted = await extractArchive({ archiveFile, targetRoot });
    expect(extracted.ok).toBe(true);
    expect(await readFile(path.join(targetRoot, 'alpha.txt'), 'utf8')).toBe('alpha-bytes');
    expect(await readFile(path.join(targetRoot, 'nested', 'beta.txt'), 'utf8')).toBe('beta-bytes');
    const alphaStat = await stat(path.join(targetRoot, 'alpha.txt'));
    expect(alphaStat.mode & 0o777).toBe(HOME_FILE_MODE);
    const nestedStat = await stat(path.join(targetRoot, 'nested'));
    expect(nestedStat.mode & 0o777).toBe(HOME_DIR_MODE);

    const verified = await verifyArchive(archiveFile);
    expect(verified.ok).toBe(true);
  });

  it('encrypted create, extract and verify round trip', async () => {
    const sourceRoot = await tempDir('amb-enc-rt-src-');
    const targetRoot = await tempDir('amb-enc-rt-dst-');
    await writeFile(path.join(sourceRoot, 'secret.txt'), 'payload', 'utf8');
    const archiveFile = path.join(sourceRoot, 'encrypted.tar');
    const key = keyFromSeed('abcdefghijklmnopqrstuvwxyz123456');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const created = await createArchive({
      sourceRoot,
      entries: ['secret.txt'],
      outFile: archiveFile,
      key,
      clock,
    });
    expect(created.ok).toBe(true);
    const extracted = await extractArchive({ archiveFile, targetRoot, key });
    expect(extracted.ok).toBe(true);
    expect(await readFile(path.join(targetRoot, 'secret.txt'), 'utf8')).toBe('payload');
    const verified = await verifyArchive(archiveFile, key);
    expect(verified.ok).toBe(true);
  });

  it('uses a fresh IV for each encrypted archive of the same input', async () => {
    const sourceRoot = await tempDir('amb-iv-src-');
    await writeFile(path.join(sourceRoot, 'same.txt'), 'same', 'utf8');
    const key = keyFromSeed('abcdefghijklmnopqrstuvwxyz123456');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const firstFile = path.join(sourceRoot, 'first.tar');
    const secondFile = path.join(sourceRoot, 'second.tar');
    expect(
      (
        await createArchive({
          sourceRoot,
          entries: ['same.txt'],
          outFile: firstFile,
          key,
          clock,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await createArchive({
          sourceRoot,
          entries: ['same.txt'],
          outFile: secondFile,
          key,
          clock,
        })
      ).ok,
    ).toBe(true);
    const first = await readFile(firstFile);
    const second = await readFile(secondFile);
    const ivOffset = ENCRYPTED_ARCHIVE_MAGIC.length;
    expect(first.subarray(ivOffset, ivOffset + 12)).not.toEqual(
      second.subarray(ivOffset, ivOffset + 12),
    );
  });
});

describe('encrypted archives', () => {
  it('fails validation on tampered ciphertext or wrong key and writes nothing', async () => {
    const sourceRoot = await tempDir('amb-enc-src-');
    const targetRoot = await tempDir('amb-enc-dst-');
    await writeFile(path.join(sourceRoot, 'secret.txt'), 'payload', 'utf8');
    const archiveFile = path.join(sourceRoot, 'encrypted.tar');
    const key = keyFromSeed('abcdefghijklmnopqrstuvwxyz123456');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const created = await createArchive({
      sourceRoot,
      entries: ['secret.txt'],
      outFile: archiveFile,
      key,
      clock,
    });
    expect(created.ok).toBe(true);
    const original = await readFile(archiveFile);
    const tampered = Buffer.from(original);
    tampered[tampered.length - 20] = tampered[tampered.length - 20] === 0 ? 1 : 0;
    const tamperedPath = path.join(sourceRoot, 'tampered.tar');
    await writeFile(tamperedPath, tampered);
    const badTamper = await extractArchive({ archiveFile: tamperedPath, targetRoot, key });
    expect(badTamper.ok).toBe(false);
    await expect(readdir(targetRoot)).resolves.toEqual([]);

    const truncatedPath = path.join(sourceRoot, 'truncated.tar');
    await writeFile(truncatedPath, original.subarray(0, original.length - 5));
    const badTruncated = await verifyArchive(truncatedPath, key);
    expect(badTruncated.ok).toBe(false);

    const wrongKey = keyFromSeed('wrong-key-wrong-key-wrong-key-wr');
    const badKey = await extractArchive({ archiveFile, targetRoot, key: wrongKey });
    expect(badKey.ok).toBe(false);
    await expect(readdir(targetRoot)).resolves.toEqual([]);
  });

  it('returns validation_failed for a key that is not 32 bytes and never puts the key in the manifest', async () => {
    const sourceRoot = await tempDir('amb-key-src-');
    await writeFile(path.join(sourceRoot, 'one.txt'), 'x', 'utf8');
    const archiveFile = path.join(sourceRoot, 'out.tar');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const shortKey = Uint8Array.from([1, 2, 3]);
    const created = await createArchive({
      sourceRoot,
      entries: ['one.txt'],
      outFile: archiveFile,
      key: shortKey,
      clock,
    });
    expect(created.ok).toBe(false);
    if (created.ok) {
      return;
    }
    expect(created.error.code).toBe('validation_failed');
    const good = await createArchive({
      sourceRoot,
      entries: ['one.txt'],
      outFile: archiveFile,
      key: keyFromSeed('abcdefghijklmnopqrstuvwxyz123456'),
      clock,
    });
    expect(good.ok).toBe(true);
    if (!good.ok) {
      return;
    }
    const serialised = JSON.stringify(good.value);
    expect(serialised.includes('abcdefghijklmnopqrstuvwxyz123456')).toBe(false);
  });
});

describe('tar-slip defenses', () => {
  it('rejects entries with parent segments when creating from unsafe paths', async () => {
    const sourceRoot = await tempDir('amb-slip-src-');
    await writeFile(path.join(sourceRoot, 'safe.txt'), 'ok', 'utf8');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const result = await createArchive({
      sourceRoot,
      entries: ['../outside.txt'],
      outFile: path.join(sourceRoot, 'bad.tar'),
      clock,
    });
    expect(result.ok).toBe(false);
  });

  it('rejects symbolic link sources', async () => {
    const sourceRoot = await tempDir('amb-link-src-');
    const target = path.join(sourceRoot, 'target.txt');
    await writeFile(target, 'data', 'utf8');
    await symlink(target, path.join(sourceRoot, 'link.txt'));
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const result = await createArchive({
      sourceRoot,
      entries: ['link.txt'],
      outFile: path.join(sourceRoot, 'bad.tar'),
      clock,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('rejects malicious tar entries on extract and verify', async () => {
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const safeEntry = manifestEntry('safe.txt', 'ok');
    const manifest = buildManifest([safeEntry], clock);
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly specs: ReadonlyArray<{
        readonly name: string;
        readonly data: Buffer;
        readonly typeFlag?: string;
        readonly linkname?: string;
      }>;
    }> = [
      {
        label: 'parent segment',
        specs: [
          { name: '../evil.txt', data: Buffer.from('bad', 'utf8') },
          {
            name: ARCHIVE_MANIFEST_NAME,
            data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
          },
        ],
      },
      {
        label: 'absolute path',
        specs: [
          { name: '/abs/evil.txt', data: Buffer.from('bad', 'utf8') },
          {
            name: ARCHIVE_MANIFEST_NAME,
            data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
          },
        ],
      },
      {
        label: 'symbolic link',
        specs: [
          {
            name: 'link.txt',
            data: Buffer.alloc(0),
            typeFlag: '2',
            linkname: '../outside',
          },
          {
            name: ARCHIVE_MANIFEST_NAME,
            data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
          },
        ],
      },
      {
        label: 'hard link',
        specs: [
          {
            name: 'hard.txt',
            data: Buffer.alloc(0),
            typeFlag: '1',
            linkname: 'safe.txt',
          },
          {
            name: ARCHIVE_MANIFEST_NAME,
            data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
          },
        ],
      },
      {
        label: 'non-canonical path',
        specs: [
          { name: './safe.txt', data: Buffer.from('ok', 'utf8') },
          {
            name: ARCHIVE_MANIFEST_NAME,
            data: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
          },
        ],
      },
    ];

    for (const testCase of cases) {
      const archiveRoot = await tempDir('amb-mal-');
      const targetRoot = await tempDir('amb-mal-dst-');
      const archiveFile = path.join(archiveRoot, 'evil.tar');
      const tarBytes = packTarBuffer(testCase.specs);
      await writeFile(archiveFile, tarBytes);
      const extracted = await extractArchive({ archiveFile, targetRoot });
      expect(extracted.ok, testCase.label).toBe(false);
      if (extracted.ok) {
        return;
      }
      expect(['forbidden', 'validation_failed']).toContain(extracted.error.code);
      await expect(readdir(targetRoot)).resolves.toEqual([]);

      const verified = await verifyArchive(archiveFile);
      expect(verified.ok, testCase.label).toBe(false);
    }
  });
});

describe('archive integrity', () => {
  it('rejects truncated plain archives and tampered entry bytes', async () => {
    const sourceRoot = await tempDir('amb-int-src-');
    const targetRoot = await tempDir('amb-int-dst-');
    await writeFile(path.join(sourceRoot, 'data.txt'), 'alpha-bytes', 'utf8');
    const archiveFile = path.join(sourceRoot, 'plain.tar');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    expect(
      (
        await createArchive({
          sourceRoot,
          entries: ['data.txt'],
          outFile: archiveFile,
          clock,
        })
      ).ok,
    ).toBe(true);

    const plain = await readFile(archiveFile);
    const truncatedFile = path.join(sourceRoot, 'truncated.tar');
    await writeFile(truncatedFile, plain.subarray(0, 256));
    expect((await verifyArchive(truncatedFile)).ok).toBe(false);
    expect((await extractArchive({ archiveFile: truncatedFile, targetRoot })).ok).toBe(false);
    await expect(readdir(targetRoot)).resolves.toEqual([]);

    const tampered = Buffer.from(plain);
    const marker = Buffer.from('alpha-bytes', 'utf8');
    const index = tampered.indexOf(marker);
    expect(index).toBeGreaterThanOrEqual(0);
    tampered[index] = tampered[index] === 97 ? 98 : 97;
    const tamperedFile = path.join(sourceRoot, 'tampered.tar');
    await writeFile(tamperedFile, tampered);
    const badVerify = await verifyArchive(tamperedFile);
    expect(badVerify.ok).toBe(false);
    if (!badVerify.ok) {
      expect(badVerify.error.code).toBe('validation_failed');
    }
  });

  it('rejects missing, extra and duplicate tar entries', async () => {
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const first = manifestEntry('a.txt', 'one');
    const second = manifestEntry('b.txt', 'two');
    const bothManifest = buildManifest([first, second], clock);
    const missingFile = path.join(await tempDir('amb-miss-'), 'missing.tar');
    await writePlainTarArchive(missingFile, bothManifest, [{ path: 'a.txt', data: 'one' }]);
    expect((await verifyArchive(missingFile)).ok).toBe(false);

    const extraManifest = buildManifest([first], clock);
    const extraFile = path.join(await tempDir('amb-extra-'), 'extra.tar');
    await writePlainTarArchive(extraFile, extraManifest, [
      { path: 'a.txt', data: 'one' },
      { path: 'b.txt', data: 'two' },
    ]);
    expect((await verifyArchive(extraFile)).ok).toBe(false);

    const duplicateFile = path.join(await tempDir('amb-dup-'), 'duplicate.tar');
    const dupManifest = buildManifest([first], clock);
    const dupBytes = packTarBuffer([
      { name: 'a.txt', data: Buffer.from('one', 'utf8') },
      { name: 'a.txt', data: Buffer.from('one-again', 'utf8') },
      {
        name: ARCHIVE_MANIFEST_NAME,
        data: Buffer.from(`${JSON.stringify(dupManifest)}\n`, 'utf8'),
      },
    ]);
    await writeFile(duplicateFile, dupBytes);
    expect((await verifyArchive(duplicateFile)).ok).toBe(false);
  });
});

describe('manifest hygiene', () => {
  it('does not include the manifest filename in user entry paths', async () => {
    const sourceRoot = await tempDir('amb-manifest-src-');
    await writeFile(path.join(sourceRoot, 'data.txt'), 'x', 'utf8');
    const clock = new FixedClock(new Date('2026-01-02T03:04:05.000Z'));
    const result = await createArchive({
      sourceRoot,
      entries: [ARCHIVE_MANIFEST_NAME],
      outFile: path.join(sourceRoot, 'out.tar'),
      clock,
    });
    expect(result.ok).toBe(false);
  });
});

describe('timestampedArchiveName', () => {
  it('returns one safe segment derived from the injected time', () => {
    const now = new Date('2026-01-02T03:04:05.678Z');
    const result = timestampedArchiveName('backup', now);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toBe('backup-2026-01-02T03-04-05-678Z');
    expect(result.value.includes('/')).toBe(false);
  });
});

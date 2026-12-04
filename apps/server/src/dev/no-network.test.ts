// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const DEV_DIR = import.meta.dirname;

const FORBIDDEN_MODULES = [
  'node:net',
  'node:http',
  'node:https',
  'node:child_process',
  'node:dgram',
  'node:tls',
  'net',
  'http',
  'https',
  'child_process',
];

const NETWORK_ADAPTER_SUBPATHS = [
  'github',
  'tickets',
  'slack',
  'harnesses',
  'models',
  'local-models',
  'federation',
  'signals',
  'docker',
  'sidecar',
  'sql',
  'eval',
];

function devSources(): string[] {
  return readdirSync(DEV_DIR)
    .filter((entry) => entry.endsWith('.ts') && !entry.endsWith('.test.ts'))
    .map((entry) => path.join(DEV_DIR, entry));
}

function importSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:from|import)\s*\(?\s*'([^']+)'/g;
  for (const match of text.matchAll(pattern)) {
    specifiers.push(match[1] ?? '');
  }
  return specifiers;
}

describe('the dev sources', () => {
  const sources = devSources();

  it('include the files this test is meant to guard', () => {
    const names = sources.map((file) => path.basename(file));
    expect(names).toEqual(
      expect.arrayContaining([
        'dev-container.ts',
        'dev-main.ts',
        'fake-github.ts',
        'fake-harnesses.ts',
        'fake-slack.ts',
        'fake-ticket-providers.ts',
        'oss-demo-seed.ts',
      ]),
    );
  });

  it('import no network or process module', () => {
    for (const file of sources) {
      const offending = importSpecifiers(readFileSync(file, 'utf8')).filter((specifier) =>
        FORBIDDEN_MODULES.includes(specifier),
      );
      expect({ file: path.basename(file), offending }).toEqual({
        file: path.basename(file),
        offending: [],
      });
    }
  });

  it('import no adapter subpath that reaches a network', () => {
    for (const file of sources) {
      const offending = importSpecifiers(readFileSync(file, 'utf8')).filter((specifier) =>
        NETWORK_ADAPTER_SUBPATHS.some((subpath) => specifier === `@ambrosio/adapters/${subpath}`),
      );
      expect({ file: path.basename(file), offending }).toEqual({
        file: path.basename(file),
        offending: [],
      });
    }
  });

  it('never call fetch', () => {
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      expect({ file: path.basename(file), calls: /(?<![.\w])fetch\s*\(/.test(text) }).toEqual({
        file: path.basename(file),
        calls: false,
      });
    }
  });

  it('import no testing subpath', () => {
    for (const file of sources) {
      expect(readFileSync(file, 'utf8')).not.toMatch(
        /@ambrosio\/[a-z-]+\/testing|@ambrosio\/testing/,
      );
    }
  });
});

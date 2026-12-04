// SPDX-License-Identifier: Apache-2.0
// Pattern-based classification of in-memory bytes before anything is persisted.

import { scan } from '@ambrosio/domain-platform';
import { ok, type Result } from '@ambrosio/kernel';

import type { ClassificationScanner, ScanClassification } from './ports/ingest';

const TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-ndjson',
]);

function baseMediaType(mediaType: string): string {
  const separator = mediaType.indexOf(';');
  return (separator === -1 ? mediaType : mediaType.slice(0, separator)).trim().toLowerCase();
}

function isTextMediaType(mediaType: string): boolean {
  const base = baseMediaType(mediaType);
  return (
    base.startsWith('text/') ||
    TEXT_MEDIA_TYPES.has(base) ||
    base.endsWith('+json') ||
    base.endsWith('+xml')
  );
}

/**
 * Classifies text by what it contains: a secret makes it `restricted`, personal data makes it
 * `confidential` and anything else is `internal`. Bytes that are not text or not valid UTF-8 cannot
 * be scanned and come back as `unknown`, which ingestion treats as restricted.
 */
export class PatternClassificationScanner implements ClassificationScanner {
  scan(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<
    Result<{ readonly classification: ScanClassification; readonly findings: readonly string[] }>
  > {
    if (!isTextMediaType(input.mediaType)) {
      return Promise.resolve(
        ok({ classification: 'unknown', findings: ['media_type_not_scannable'] }),
      );
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input.bytes);
    } catch {
      return Promise.resolve(ok({ classification: 'unknown', findings: ['not_valid_utf8'] }));
    }
    const counts = scan(text);
    const findings: string[] = [];
    if (counts.secrets > 0) {
      findings.push(`secret:${String(counts.secrets)}`);
    }
    if (counts.pii > 0) {
      findings.push(`pii:${String(counts.pii)}`);
    }
    if (counts.customerIds > 0) {
      findings.push(`customer_id:${String(counts.customerIds)}`);
    }
    if (counts.secrets > 0) {
      return Promise.resolve(ok({ classification: 'restricted', findings }));
    }
    if (counts.pii > 0 || counts.customerIds > 0) {
      return Promise.resolve(ok({ classification: 'confidential', findings }));
    }
    return Promise.resolve(ok({ classification: 'internal', findings }));
  }
}

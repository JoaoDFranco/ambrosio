// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import type { ExplainerDocument } from '@ambrosio/schemas';

import {
  EXPLAINER_EXPORT_CSP,
  EXPLAINER_EXPORT_SCRIPT,
  renderExplainerHtml,
} from './explainer-html';

const baseDocument: ExplainerDocument = {
  explainerId: 'ex_1',
  subject: { kind: 'pr', ref: 'org/repo#99' },
  blocks: [
    { type: 'summary', text: 'Overview', cites: ['ku_1'] },
    {
      type: 'check',
      question: 'Does the flag guard the path?',
      answerCites: ['ku_2'],
    },
  ],
  freeform: false,
};

function scriptHashFromCsp(csp: string): string | undefined {
  const match = /script-src 'sha256-([^']+)'/.exec(csp);
  return match?.[1];
}

describe('renderExplainerHtml', () => {
  it('non-freeform export contains the CSP meta tag, exactly one trusted script, and no event handlers', () => {
    const result = renderExplainerHtml(baseDocument, {
      freeformEnabled: false,
      exportedAt: '2026-03-28T12:00:00Z',
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain(`content="${EXPLAINER_EXPORT_CSP}"`);
    expect(result.value.match(/<script/g)?.length).toBe(1);
    expect(result.value).toContain(`<script>${EXPLAINER_EXPORT_SCRIPT}</script>`);
    expect(result.value).not.toMatch(/\son[a-z]+\s*=/i);
    const expectedHash = createHash('sha256')
      .update(EXPLAINER_EXPORT_SCRIPT, 'utf8')
      .digest('base64');
    expect(scriptHashFromCsp(EXPLAINER_EXPORT_CSP)).toBe(expectedHash);
  });

  it('escapes a summary block containing script markup', () => {
    const doc: ExplainerDocument = {
      ...baseDocument,
      blocks: [{ type: 'summary', text: '<script>alert(1)</script>', cites: ['ku_1'] }],
    };
    const result = renderExplainerHtml(doc, {
      freeformEnabled: false,
      exportedAt: '2026-03-28T12:00:00Z',
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(result.value).not.toContain('<script>alert(1)</script>');
  });

  it('embeds freeform content only in a sandboxed iframe when freeform is enabled', () => {
    const doc: ExplainerDocument = {
      ...baseDocument,
      freeform: true,
      html: '<p>Agent HTML</p>',
    };
    const result = renderExplainerHtml(doc, {
      freeformEnabled: true,
      exportedAt: '2026-03-28T12:00:00Z',
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('sandbox="allow-scripts"');
    expect(result.value).not.toContain('allow-same-origin');
    expect(result.value).toContain('srcdoc=');
    expect(result.value).toContain('&lt;p&gt;Agent HTML&lt;/p&gt;');
    expect(result.value.slice(0, result.value.indexOf('srcdoc='))).not.toContain(
      '&lt;p&gt;Agent HTML&lt;/p&gt;',
    );
  });

  it('omits freeform content with a disabled notice when freeformEnabled is false', () => {
    const doc: ExplainerDocument = {
      ...baseDocument,
      freeform: true,
      html: '<p>Hidden</p>',
    };
    const result = renderExplainerHtml(doc, {
      freeformEnabled: false,
      exportedAt: '2026-03-28T12:00:00Z',
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value).toContain('Free-form explainer content is disabled');
    expect(result.value).not.toContain('<p>Hidden</p>');
  });

  it('returns schema_mismatch for an invalid document shape', () => {
    const invalid = { ...baseDocument, blocks: [{ type: 'unknown', text: 'x' }] };
    const result = renderExplainerHtml(invalid as ExplainerDocument, {
      freeformEnabled: false,
      exportedAt: '2026-03-28T12:00:00Z',
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('schema_mismatch');
  });
});

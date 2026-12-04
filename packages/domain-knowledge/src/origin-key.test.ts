// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  ORIGIN_UNCERTAIN_FLAG,
  assignSpanOrigins,
  deriveOriginKey,
  normaliseOriginUrl,
} from './origin-key';

const hash = 'f'.repeat(64);

function normalised(raw: string): string | null {
  const result = normaliseOriginUrl(raw);
  return result.ok ? result.value : null;
}

describe('normaliseOriginUrl', () => {
  it('lowercases scheme and host and drops default ports', () => {
    expect(normalised('HTTPS://Example.COM:443/Path')).toBe('https://example.com/Path');
    expect(normalised('http://example.com:80/a')).toBe('http://example.com/a');
    expect(normalised('https://example.com:8443/a')).toBe('https://example.com:8443/a');
  });

  it('strips tracking parameters and sorts the rest', () => {
    expect(
      normalised('https://example.com/p?utm_source=x&b=2&fbclid=1&a=1&gclid=2&ref=z&mc_cid=9'),
    ).toBe('https://example.com/p?a=1&b=2');
  });

  it('keeps line and comment anchors and drops other fragments', () => {
    expect(normalised('https://example.com/f#L10')).toBe('https://example.com/f#L10');
    expect(normalised('https://example.com/f#L10-L20')).toBe('https://example.com/f#L10-L20');
    expect(normalised('https://example.com/i#issuecomment-42')).toBe(
      'https://example.com/i#issuecomment-42',
    );
    expect(normalised('https://example.com/i#discussion_r7')).toBe(
      'https://example.com/i#discussion_r7',
    );
    expect(normalised('https://example.com/f#section-two')).toBe('https://example.com/f');
  });

  it('rejects malformed and non-web urls', () => {
    expect(normaliseOriginUrl('not a url').ok).toBe(false);
    expect(normaliseOriginUrl('ftp://example.com/a').ok).toBe(false);
  });

  it('treats tracking variants of one page as the same origin', () => {
    const a = deriveOriginKey({ url: 'https://example.com/p?utm_medium=a#top', contentHash: hash });
    const b = deriveOriginKey({ url: 'https://EXAMPLE.com/p', contentHash: 'e'.repeat(64) });
    expect(a.originKey).toBe(b.originKey);
    expect(a.originKey).toBe('url:https://example.com/p');
  });
});

describe('deriveOriginKey', () => {
  it('shares one key across notes, transcript and summary of a meeting', () => {
    const notes = deriveOriginKey({ meetingId: 'm-1', contentHash: hash });
    const transcript = deriveOriginKey({ meetingId: 'm-1', contentHash: 'e'.repeat(64) });
    expect(notes.originKey).toBe('meeting:m-1');
    expect(transcript.originKey).toBe(notes.originKey);
    expect(notes.flags).toEqual([]);
  });

  it('falls back to the content hash with an uncertainty flag', () => {
    expect(deriveOriginKey({ contentHash: hash })).toEqual({
      originKey: `src:${hash}`,
      flags: [ORIGIN_UNCERTAIN_FLAG],
    });
    expect(deriveOriginKey({ url: 'nope', contentHash: hash }).flags).toEqual([
      ORIGIN_UNCERTAIN_FLAG,
    ]);
  });
});

describe('assignSpanOrigins', () => {
  const prText =
    'The billing service retries failed invoice submissions three times with exponential backoff before parking the invoice for manual review by the finance team.';
  const linked = [{ originKey: 'url:https://example.com/pr/1', text: prText }];

  it('lets a quoting chat span inherit the pull request origin', () => {
    const quote = `As the PR says: ${prText}`;
    expect(assignSpanOrigins({ ownKey: 'src:chat', spans: [quote], linked })).toEqual([
      'url:https://example.com/pr/1',
    ]);
  });

  it('collapses a pull request, a quoting chat and a meeting recap to one origin', () => {
    const recap = prText.toUpperCase();
    const origins = assignSpanOrigins({
      ownKey: 'meeting:m-9',
      spans: [prText, `quote: ${prText}`, recap],
      linked,
    });
    expect(new Set(origins)).toEqual(new Set(['url:https://example.com/pr/1']));
  });

  it('keeps the own key for a novel span', () => {
    const novel =
      'Finance wants a weekly digest of parked invoices so nothing waits longer than two business days for a decision.';
    expect(assignSpanOrigins({ ownKey: 'src:chat', spans: [novel], linked })).toEqual(['src:chat']);
  });

  it('uses whole-text equality for short spans', () => {
    const shortLinked = [{ originKey: 'src:a', text: 'Retries are capped at three.' }];
    expect(
      assignSpanOrigins({
        ownKey: 'src:b',
        spans: ['retries are capped at three'],
        linked: shortLinked,
      }),
    ).toEqual(['src:a']);
    expect(
      assignSpanOrigins({
        ownKey: 'src:b',
        spans: ['Retries are capped at five.'],
        linked: shortLinked,
      }),
    ).toEqual(['src:b']);
  });

  it('keeps the own key for a span with no linked sources', () => {
    expect(assignSpanOrigins({ ownKey: 'src:b', spans: ['anything'], linked: [] })).toEqual([
      'src:b',
    ]);
  });
});

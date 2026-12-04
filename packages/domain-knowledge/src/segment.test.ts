// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { diffSegments, extractFrontMatter, segmentMarkdown, TIME_WINDOW_SECONDS } from './segment';

describe('segmentMarkdown', () => {
  it('splits by headings with paths, preamble, front matter, ignoring fenced headings', () => {
    const markdown = `---
title: Demo
---

Intro paragraph.

\`\`\`md
# Not a heading
\`\`\`

## Section

Detail line.
`;
    const frontMatter = extractFrontMatter(markdown);
    expect(frontMatter.raw).toContain('title: Demo');
    const segments = segmentMarkdown(markdown, 'headings');
    expect(segments).toEqual([
      expect.objectContaining({
        headingPath: [],
        level: 0,
        startLine: 4,
        endLine: 10,
        text: expect.stringContaining('Intro paragraph.') as string,
      }),
      expect.objectContaining({
        headingPath: ['Section'],
        level: 2,
        startLine: 11,
        endLine: 14,
        text: expect.stringContaining('Detail line.') as string,
      }),
    ]);
    const sourceLines = markdown.split('\n');
    expect(sourceLines[10]).toBe('## Section');
    expect(sourceLines[4]).toBe('Intro paragraph.');
    const section = segments.find((segment) => segment.headingPath.join('/') === 'Section');
    expect(section?.text).not.toContain('# Not a heading');
  });

  it('counts speaker and time segment lines from the source when front matter is present', () => {
    const transcript = `---
kind: transcript
---
[00:00:05] Host: Welcome.
[00:06:10] Guest: Thanks.
`;
    const speakers = segmentMarkdown(transcript, 'speakers');
    expect(speakers.map((segment) => [segment.startLine, segment.endLine])).toEqual([
      [4, 4],
      [5, 6],
    ]);
    const timed = segmentMarkdown(transcript, 'time');
    expect(timed.map((segment) => segment.startLine)).toEqual([4, 5]);
  });

  it('recognises front matter with CRLF line endings and a closing delimiter at end of input', () => {
    const crlf = '---\r\ntitle: Demo\r\n---\r\n# Heading\r\nBody.\r\n';
    expect(extractFrontMatter(crlf).raw).toBe('title: Demo');
    expect(segmentMarkdown(crlf, 'headings')).toEqual([
      expect.objectContaining({ headingPath: ['Heading'], startLine: 4, text: '# Heading\nBody.' }),
    ]);

    const onlyFrontMatter = '---\ntitle: Demo\n---';
    expect(extractFrontMatter(onlyFrontMatter)).toEqual({ raw: 'title: Demo', body: '' });
    expect(segmentMarkdown(onlyFrontMatter, 'headings')).toEqual([]);
  });

  it('builds nested heading paths and pops the stack on sibling or shallower headings', () => {
    const segments = segmentMarkdown('# A\n## B\n### C\n## D\n', 'headings');
    expect(segments.map((segment) => segment.headingPath)).toEqual([
      ['A'],
      ['A', 'B'],
      ['A', 'B', 'C'],
      ['A', 'D'],
    ]);
    expect(segments.map((segment) => segment.level)).toEqual([1, 2, 3, 2]);
  });

  it('recognises indented fences and does not close a fence on a line with an info string', () => {
    const markdown = `# Top
   \`\`\`
# Inside indented fence
\`\`\`js
# Still inside
\`\`\`
## After
`;
    const segments = segmentMarkdown(markdown, 'headings');
    expect(segments.map((segment) => segment.headingPath)).toEqual([['Top'], ['Top', 'After']]);
    expect(segments[0]?.text).toContain('# Still inside');
  });

  it('segments transcripts by speaker and by time deterministically', () => {
    const transcript = `[00:00:05] Host: Welcome everyone.
**Guest:** Thanks for having me.
[00:06:10] Host: Next topic.
`;
    const speakers = segmentMarkdown(transcript, 'speakers');
    expect(speakers.map((segment) => segment.headingPath[0])).toEqual(['Host', 'Guest', 'Host']);

    const timed = segmentMarkdown(transcript, 'time', { windowSeconds: TIME_WINDOW_SECONDS });
    expect(timed.map((segment) => segment.headingPath[0])).toEqual(['window-0', 'window-1']);
    expect(timed[0]).toMatchObject({ startLine: 1, endLine: 2 });
    expect(timed[1]).toMatchObject({ startLine: 3, endLine: 4 });
    const again = segmentMarkdown(transcript, 'time', { windowSeconds: TIME_WINDOW_SECONDS });
    expect(again.map((segment) => segment.hash)).toEqual(timed.map((segment) => segment.hash));
  });

  it('returns no segments for empty input', () => {
    expect(segmentMarkdown('   \n  ', 'headings')).toEqual([]);
  });
});

describe('diffSegments', () => {
  it('reports only added, changed, and removed spans on re-ingestion', () => {
    const before = segmentMarkdown('# One\n\nAlpha.\n\n## Two\n\nBeta.\n', 'headings');
    const after = segmentMarkdown('# One\n\nAlpha updated.\n\n## Two\n\nBeta.\n', 'headings');
    const diff = diffSegments(before, after);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed.length).toBe(1);
    expect(diff.changed[0]?.headingPath).toEqual(['One']);
  });

  it('pairs repeated heading paths and speaker turns by occurrence order', () => {
    const duplicateHeadings = `# Parent

## Example

First body.

## Example

Second body.
`;
    const beforeDup = segmentMarkdown(duplicateHeadings, 'headings');
    const afterFirstChanged = segmentMarkdown(
      duplicateHeadings.replace('First body.', 'First body revised.'),
      'headings',
    );
    const dupDiff = diffSegments(beforeDup, afterFirstChanged);
    expect(dupDiff.changed).toHaveLength(1);
    expect(dupDiff.changed[0]?.text).toContain('First body revised.');
    expect(dupDiff.changed[0]?.headingPath).toEqual(['Parent', 'Example']);

    const transcript = `[00:00:05] Host: Opening remark.
[00:00:10] Guest: Reply.
[00:00:15] Host: Closing remark.
`;
    const beforeSpeakers = segmentMarkdown(transcript, 'speakers');
    const afterSpeakers = segmentMarkdown(
      transcript.replace('Opening remark.', 'Opening remark updated.'),
      'speakers',
    );
    const speakerDiff = diffSegments(beforeSpeakers, afterSpeakers);
    expect(speakerDiff.changed).toHaveLength(1);
    expect(speakerDiff.changed[0]?.headingPath).toEqual(['Host']);
    expect(speakerDiff.changed[0]?.text).toContain('Opening remark updated.');
  });
});

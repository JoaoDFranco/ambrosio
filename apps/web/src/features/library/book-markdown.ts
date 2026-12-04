// SPDX-License-Identifier: Apache-2.0
/** Chapter slicing for the Markdown rendering of a book. */

function headingTitle(line: string): string | undefined {
  const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  return match?.[1];
}

/**
 * Returns the Markdown slice for one chapter when its heading and the next chapter heading are both
 * found in order; otherwise the whole document, so no content is ever hidden by a guess.
 */
export function sliceChapterMarkdown(
  markdown: string,
  titles: readonly string[],
  index: number,
): string {
  const title = titles[index];
  if (title === undefined) {
    return markdown;
  }
  const lines = markdown.split('\n');
  const starts: number[] = [];
  let cursor = 0;
  for (const wanted of titles) {
    let found = -1;
    for (let i = cursor; i < lines.length; i += 1) {
      if (headingTitle(lines[i] ?? '') === wanted) {
        found = i;
        break;
      }
    }
    if (found === -1) {
      return markdown;
    }
    starts.push(found);
    cursor = found + 1;
  }
  const start = starts[index] ?? 0;
  const end = starts[index + 1] ?? lines.length;
  return lines.slice(start, end).join('\n');
}

// SPDX-License-Identifier: Apache-2.0
/** Single chat bubble with sanitised Markdown for assistant turns. */

import type { ChipReference } from './reference-chips.js';
import { Markdown } from './markdown.js';

export type ChatMessageProps = {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly references?: readonly ChipReference[];
  readonly skill?: string;
  readonly createdAt: string;
  readonly streaming?: boolean;
  readonly onOpenReference?: (reference: ChipReference) => void;
};

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function ChatMessage({
  role,
  content,
  references,
  skill,
  createdAt,
  streaming = false,
  onOpenReference,
}: ChatMessageProps): React.JSX.Element {
  const busyProps = streaming ? { 'aria-busy': true as const } : {};

  return (
    <article className="bubble message-enter" data-role={role} {...busyProps}>
      {role === 'assistant' ? (
        references !== undefined && onOpenReference !== undefined ? (
          <Markdown source={content} references={references} onOpenReference={onOpenReference} />
        ) : (
          <Markdown source={content} />
        )
      ) : (
        <p>{content}</p>
      )}
      <footer className="bubble-footer">
        <time dateTime={createdAt}>{formatTimestamp(createdAt)}</time>
        {skill !== undefined && skill.length > 0 ? <span>{skill}</span> : null}
      </footer>
    </article>
  );
}

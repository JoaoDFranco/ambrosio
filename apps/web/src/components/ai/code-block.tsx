// SPDX-License-Identifier: Apache-2.0
/** Trusted code presentation for AI artifacts. */

/* eslint-disable react-refresh/only-export-components -- anchor helper and types are part of the public API */

import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { IconButton } from '../ui/icon-button.js';

export type CodeAnchor = {
  repo: string;
  path: string;
  sha: string;
  startLine: number;
  endLine: number;
};

export type CodeBlockProps = {
  code: string;
  language?: string;
  anchor?: CodeAnchor;
  onOpenAnchor?: (anchor: CodeAnchor) => void;
};

export function formatCodeAnchor(anchor: CodeAnchor): string {
  const shortSha = anchor.sha.slice(0, 7);
  return `${anchor.repo}/${anchor.path}@${shortSha} L${anchor.startLine}–L${anchor.endLine}`;
}

export function CodeBlock({
  code,
  language,
  anchor,
  onOpenAnchor,
}: CodeBlockProps): React.JSX.Element {
  const liveId = useId();
  const copyResetTimerRef = useRef<number | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== undefined) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async (): Promise<void> => {
    setCopyError(null);
    if (navigator.clipboard?.writeText === undefined) {
      setCopyError('Copy failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (copyResetTimerRef.current !== undefined) {
        window.clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyResetTimerRef.current = undefined;
      }, 2000);
    } catch {
      setCopyError('Copy failed');
    }
  }, [code]);

  let caption: ReactNode = null;
  if (anchor !== undefined) {
    const label = formatCodeAnchor(anchor);
    if (onOpenAnchor !== undefined) {
      caption = (
        <button
          type="button"
          className="reference-chip"
          data-testid="reference-chip"
          onClick={() => {
            onOpenAnchor(anchor);
          }}
        >
          {label}
        </button>
      );
    } else {
      caption = (
        <span className="reference-chip" data-testid="reference-chip">
          {label}
        </span>
      );
    }
  }

  return (
    <figure className="stack" data-gap="2">
      {language !== undefined && language.length > 0 ? (
        <figcaption className="muted">{language}</figcaption>
      ) : null}
      {caption}
      <pre className="code-block">
        <IconButton
          className="code-block-copy"
          label="Copy code"
          icon={copied ? Check : Copy}
          data-copied={copied ? 'true' : undefined}
          onClick={() => {
            void handleCopy();
          }}
        />
        <code>{code}</code>
      </pre>
      <span id={liveId} className="sr-only" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
      {copyError !== null ? (
        <span className="muted" role="status">
          {copyError}
        </span>
      ) : null}
    </figure>
  );
}

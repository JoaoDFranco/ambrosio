// SPDX-License-Identifier: Apache-2.0
/** Explainer: typed blocks, free-form HTML only in a sandbox, promotion after human review. */

import { assertNever } from '@ambrosio/kernel';
import { isToggleModeOn, type ExplainerBlock, type ExplainerDocument } from '@ambrosio/schemas';
import { useState } from 'react';
import { useParams } from 'react-router';

import { apiBaseFor, apiPath } from '../../api/client';
import { getActiveWorkspaceSlug } from '../../api/workspace';
import { useToggles } from '../../api/hooks/platform';
import { useExplainer, usePromoteExplainer } from '../../api/hooks/knowledge';
import { CodeBlock } from '../../components/ai/code-block';
import { SandboxedFrame } from '../../components/ai/sandboxed-frame';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';

const FREEFORM_TOGGLE_KEY = 'explainers.freeform';
const FREEFORM_FRAME_HEIGHT = 480;

function CitesList({ cites }: { readonly cites: readonly string[] }): React.JSX.Element {
  return (
    <ul className="cluster" data-gap="2" aria-label="Citations">
      {cites.map((cite) => (
        <li key={cite}>
          <Badge tone="neutral">{cite}</Badge>
        </li>
      ))}
    </ul>
  );
}

function RevealCheck({
  block,
}: {
  readonly block: Extract<ExplainerBlock, { type: 'check' }>;
}): React.JSX.Element {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="stack" data-gap="2">
      <p>{block.question}</p>
      <Button
        size="sm"
        onClick={() => {
          setRevealed((current) => !current);
        }}
      >
        {revealed ? 'Hide answer' : 'Reveal answer'}
      </Button>
      {revealed ? <CitesList cites={block.answerCites} /> : null}
    </div>
  );
}

function headingTag(level: number): 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' {
  switch (level) {
    case 1:
      return 'h1';
    case 2:
      return 'h2';
    case 3:
      return 'h3';
    case 4:
      return 'h4';
    case 5:
      return 'h5';
    default:
      return 'h6';
  }
}

function renderExplainerBlock(block: ExplainerBlock): React.JSX.Element {
  switch (block.type) {
    case 'heading': {
      const Tag = headingTag(block.level);
      return <Tag>{block.text}</Tag>;
    }
    case 'paragraph':
      return <p>{block.text}</p>;
    case 'summary':
      return (
        <div className="stack" data-gap="2">
          <p>{block.text}</p>
          <CitesList cites={block.cites} />
        </div>
      );
    case 'callout':
      return (
        <p className="work-banner" role="note">
          {block.text}
        </p>
      );
    case 'list': {
      const items = block.items.map((item) => <li key={item}>{item}</li>);
      return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table':
      return (
        <table>
          <thead>
            <tr>
              {block.headers.map((header) => (
                <th key={header}>{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'code':
      return (
        <CodeBlock
          code={`${block.repo}/${block.path}@${block.sha.slice(0, 7)} L${block.lines[0]}-L${block.lines[1]}`}
          anchor={{
            repo: block.repo,
            path: block.path,
            sha: block.sha,
            startLine: block.lines[0],
            endLine: block.lines[1],
          }}
        />
      );
    case 'diagram':
      return (
        <div className="stack" data-gap="2">
          <CodeBlock code={block.source} language={block.format} />
          <CitesList cites={block.cites} />
        </div>
      );
    case 'data-flow':
      return (
        <ol className="stack" data-gap="1">
          {block.steps.map((step) => (
            <li key={step.label}>
              <strong>{step.label}</strong> {step.detail}
            </li>
          ))}
        </ol>
      );
    case 'timeline':
      return (
        <ol className="stack" data-gap="1">
          {block.events.map((event) => (
            <li key={`${event.when}-${event.label}`}>
              <span className="muted">{event.when}</span> {event.label}
            </li>
          ))}
        </ol>
      );
    case 'comparison':
      return (
        <table>
          <thead>
            <tr>
              <th>{block.columns[0]}</th>
              <th>{block.columns[1]}</th>
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td>{row[0]}</td>
                <td>{row[1]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'check':
      return <RevealCheck block={block} />;
    default:
      return assertNever(block);
  }
}

function FreeformBody({
  document,
  enabled,
}: {
  readonly document: Extract<ExplainerDocument, { freeform: true }>;
  readonly enabled: boolean;
}): React.JSX.Element {
  return (
    <div data-testid="explainer-freeform-frame">
      <SandboxedFrame
        html={document.html}
        title="Free-form explainer"
        enabled={enabled}
        height={FREEFORM_FRAME_HEIGHT}
      />
    </div>
  );
}

function explainerExportHref(slug: string | undefined, id: string): string | undefined {
  if (slug === undefined) {
    return undefined;
  }
  try {
    return `${apiBaseFor(slug)}${apiPath('/explainers/{id}/export.html', { id })}`;
  } catch {
    return undefined;
  }
}

export function ExplainerPage(): React.JSX.Element {
  const params = useParams();
  const id = params['id'];
  const explainerQuery = useExplainer(id);
  const togglesQuery = useToggles();
  const promote = usePromoteExplainer();
  const [reviewed, setReviewed] = useState(false);
  const [reviewNote, setReviewNote] = useState('');
  const [message, setMessage] = useState<string | undefined>();
  const [promoted, setPromoted] = useState(false);

  if (explainerQuery.isLoading) {
    return (
      <div data-testid="explainer-page" aria-label="Loading explainer">
        <Skeleton />
      </div>
    );
  }
  if (explainerQuery.isError || explainerQuery.data === undefined || id === undefined) {
    return (
      <div data-testid="explainer-page" role="alert">
        This explainer could not be loaded.
      </div>
    );
  }

  const document = explainerQuery.data.document;
  const freeformToggle = togglesQuery.data?.items.find(
    (toggle) => toggle.key === FREEFORM_TOGGLE_KEY,
  );
  const freeformEnabled = freeformToggle !== undefined && isToggleModeOn(freeformToggle.mode);
  const exportHref = explainerExportHref(params['slug'] ?? getActiveWorkspaceSlug(), id);
  const canPromote = reviewed && reviewNote.trim().length > 0 && !promoted;

  const handlePromote = async (): Promise<void> => {
    if (!canPromote) {
      return;
    }
    setMessage(undefined);
    try {
      await promote.mutateAsync({ id, reviewNote: reviewNote.trim() });
      setPromoted(true);
      setMessage('Promotion created a proposal. Review it with the other proposals.');
    } catch {
      setMessage('The explainer could not be promoted.');
    }
  };

  return (
    <article className="stack" data-gap="4" data-testid="explainer-page">
      <header className="cluster" data-gap="2">
        <Badge tone="neutral">{document.subject.kind}</Badge>
        <span className="mono">{document.subject.ref}</span>
      </header>
      {document.freeform ? (
        <FreeformBody document={document} enabled={freeformEnabled} />
      ) : (
        <div className="stack" data-gap="3">
          {document.blocks.map((block, index) => (
            <div key={index} data-testid={`explainer-block-${index}`}>
              {renderExplainerBlock(block)}
            </div>
          ))}
        </div>
      )}
      <section className="stack" data-gap="2" aria-label="Review and promote">
        <Checkbox
          label="I reviewed this explainer"
          checked={reviewed}
          data-testid="explainer-reviewed"
          onCheckedChange={(checked) => {
            setReviewed(checked === true);
          }}
        />
        <label className="stack" data-gap="1">
          <span className="field-label">Review note</span>
          <Textarea
            data-testid="explainer-review-note"
            value={reviewNote}
            onChange={(event) => {
              setReviewNote(event.target.value);
            }}
          />
        </label>
        <div className="cluster" data-gap="2">
          <Button
            variant="primary"
            data-testid="explainer-promote"
            disabled={!canPromote}
            loading={promote.isPending}
            onClick={() => {
              void handlePromote();
            }}
          >
            Promote
          </Button>
          {exportHref !== undefined ? (
            <a data-testid="explainer-export" href={exportHref} download={`explainer-${id}.html`}>
              Export HTML
            </a>
          ) : null}
        </div>
        {message !== undefined ? <p role="status">{message}</p> : null}
      </section>
    </article>
  );
}

// SPDX-License-Identifier: Apache-2.0
/** Knowledge bag of one agent: layered rows, decisions, human notes and exemplars. */

/* eslint-disable react-refresh/only-export-components -- pure helpers are exported for tests */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import type { KnowledgeReference } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';

import {
  useAgentBag,
  useCreateKnowledgeReference,
  usePackageBagDecision,
} from '../../api/hooks/blueprints';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Textarea } from '../../components/ui/textarea';
import { useWorkspacePath } from '../../lib/workspace-path';
import { useApprovedWrite } from '../catalogue/approved-write';

export type BagPageProps = {
  readonly agentKey?: string;
};

type BagLayer = KnowledgeReference['layer'];

const BAG_LAYERS: readonly BagLayer[] = ['public', 'team', 'personal'];

const NORMATIVE_WORDING = /\b(must|must not|shall|shall not|always|never|required|forbidden)\b/i;

/** True when a note reads like a rule, which belongs in a policy bundle instead of the bag. */
export function hasNormativeWording(text: string): boolean {
  return NORMATIVE_WORDING.test(text);
}

const NORMATIVE_WARNING =
  'This note reads like a rule. Rules belong in policy bundles; a bag note is only advice.';

const HIDE_UNAVAILABLE =
  'Hiding is only available on your personal layer; a shared row can only be retired for everyone.';

function layerLabel(layer: BagLayer): string {
  switch (layer) {
    case 'public':
      return 'Public layer';
    case 'team':
      return 'Team layer';
    case 'personal':
      return 'Personal layer';
    default:
      return assertNever(layer);
  }
}

function statusTone(status: KnowledgeReference['status']): BadgeTone {
  switch (status) {
    case 'active':
      return 'success';
    case 'candidate':
      return 'info';
    case 'stale':
      return 'warning';
    case 'retired':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function revisionOf(key: string): number {
  const match = /@r(\d+)$/.exec(key);
  return match === null ? 1 : Number(match[1]);
}

type BagDecision = 'keep' | 'hide' | 'retire';

type RowProps = {
  readonly reference: KnowledgeReference;
  readonly onDecide: (reference: KnowledgeReference, decision: BagDecision) => void;
};

function ExemplarBody({
  reference,
}: {
  readonly reference: KnowledgeReference;
}): React.JSX.Element {
  const prs = reference.pointers.filter((pointer) => pointer.kind === 'pr');
  return (
    <ul data-testid={`bag-exemplar-${reference.key}`} aria-label="Exemplar">
      {prs.map((pointer) => (
        <li key={pointer.ref}>
          <span>PR {pointer.ref}</span>
          {pointer.mergedSha !== undefined ? <code> merged {pointer.mergedSha}</code> : null}
        </li>
      ))}
    </ul>
  );
}

function BagRow({ reference, onDecide }: RowProps): React.JSX.Element {
  const isNote = reference.kind === 'note';
  const warn = isNote && hasNormativeWording(reference.body);
  const decidable = reference.id !== undefined;
  const canHide = reference.layer === 'personal';
  return (
    <li className="stack" data-gap="2" data-testid={`bag-row-${reference.key}`}>
      <div className="cluster" data-gap="2" data-wrap="true">
        <strong>{reference.key}</strong>
        <Badge>{reference.kind}</Badge>
        <Badge tone={statusTone(reference.status)}>{reference.status}</Badge>
      </div>
      {reference.kind === 'exemplar' ? (
        <ExemplarBody reference={reference} />
      ) : (
        <p>{reference.body}</p>
      )}
      {warn ? (
        <p role="alert" data-testid={`bag-row-warning-${reference.key}`}>
          {NORMATIVE_WARNING}
        </p>
      ) : null}
      <div className="cluster" data-gap="2">
        <Button
          size="sm"
          data-testid={`bag-keep-${reference.key}`}
          disabled={!decidable}
          onClick={() => {
            onDecide(reference, 'keep');
          }}
        >
          Keep
        </Button>
        <Button
          size="sm"
          data-testid={`bag-hide-${reference.key}`}
          disabled={!decidable || !canHide}
          title={canHide ? undefined : HIDE_UNAVAILABLE}
          onClick={() => {
            onDecide(reference, 'hide');
          }}
        >
          Hide for me
        </Button>
        {canHide ? null : (
          <span className="muted" data-testid={`bag-hide-note-${reference.key}`}>
            {HIDE_UNAVAILABLE}
          </span>
        )}
        <Button
          size="sm"
          data-testid={`bag-retire-${reference.key}`}
          disabled={!decidable}
          onClick={() => {
            onDecide(reference, 'retire');
          }}
        >
          Retire
        </Button>
      </div>
    </li>
  );
}

type NoteFormProps = { readonly agentKey: string };

function NoteForm({ agentKey }: NoteFormProps): React.JSX.Element {
  const createReference = useCreateKnowledgeReference();
  const [body, setBody] = useState('');
  const [layer, setLayer] = useState<'team' | 'personal'>('personal');
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    setError(null);
    void createReference
      .mutateAsync({
        key: agentKey,
        layer,
        kind: 'note',
        body: body.trim(),
        pointers: [],
        appliesWhen: {},
        source: { kind: 'my_note' },
      })
      .then(() => {
        setBody('');
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'The note could not be saved.');
      });
  };

  return (
    <section className="stack" data-gap="3" aria-label="Add a note" data-testid="bag-note-form">
      <h2>Add a note</h2>
      <label className="stack" data-gap="2">
        <span className="field-label">Note</span>
        <Textarea
          data-testid="bag-note-input"
          value={body}
          onChange={(event) => {
            setBody(event.target.value);
          }}
        />
      </label>
      {hasNormativeWording(body) ? (
        <p role="alert" data-testid="bag-note-warning">
          {NORMATIVE_WARNING}
        </p>
      ) : null}
      <div className="cluster" data-gap="3">
        <label className="cluster" data-gap="2">
          <span className="field-label">Layer</span>
          <select
            className="input"
            data-testid="bag-note-layer"
            value={layer}
            onChange={(event) => {
              setLayer(event.target.value as 'team' | 'personal');
            }}
          >
            <option value="personal">Personal</option>
            <option value="team">Team</option>
          </select>
        </label>
        <Button
          variant="primary"
          size="sm"
          data-testid="bag-note-save"
          disabled={body.trim().length === 0}
          loading={createReference.isPending}
          onClick={submit}
        >
          Save note
        </Button>
      </div>
      {error !== null ? (
        <p role="alert" data-testid="bag-note-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function BagPage({ agentKey }: BagPageProps): React.JSX.Element {
  const params = useParams();
  const key = agentKey ?? params['key'];
  const workspacePath = useWorkspacePath();
  const bag = useAgentBag(key);
  const decide = usePackageBagDecision();
  const approved = useApprovedWrite();

  const references = useMemo(
    () => (bag.data?.pages ?? []).flatMap((page) => page.items),
    [bag.data],
  );

  if (key === undefined) {
    return (
      <div data-testid="bag-page">
        <EmptyState title="No agent selected" testId="bag-missing" />
      </div>
    );
  }

  const handleDecide = (reference: KnowledgeReference, decision: BagDecision): void => {
    if (reference.id === undefined) {
      return;
    }
    const referenceId = reference.id;
    const baseReferenceRev = revisionOf(reference.key);
    const wire = decision === 'keep' ? 'accept' : decision === 'hide' ? 'reject' : 'retire';
    const reason = decision === 'hide' ? 'hidden for me' : undefined;
    const payloadHash = hashPayload({
      kind: 'bag_decision',
      referenceId,
      baseReferenceRev,
      decision: wire,
      body: reference.body,
      pointers: reference.pointers,
      appliesWhen: reference.appliesWhen,
    });
    const payload = { entries: [{ referenceId, baseRev: baseReferenceRev, payloadHash }] };
    approved.request({
      action: 'knowledge.accept',
      destination: reference.key,
      summary: `Record "${wire}" on bag row ${reference.key}. Only the bag changes, never the package version.`,
      payload,
      run: (approvalId) =>
        decide.mutateAsync(
          wire === 'accept'
            ? { key, decision: wire, referenceId, baseReferenceRev, payloadHash, approvalId }
            : {
                key,
                decision: wire,
                referenceId,
                baseReferenceRev,
                payloadHash,
                approvalId,
                ...(reason === undefined ? {} : { reason }),
              },
        ),
    });
  };

  return (
    <div className="stack" data-gap="6" data-testid="bag-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Bag: {key}</h1>
        <Link to={workspacePath(`agents/${encodeURIComponent(key)}`)}>Agent</Link>
      </header>
      <p className="muted">
        Bag edits change bag rows only. They never change the package version.
      </p>
      {bag.isError ? (
        <p role="alert" data-testid="bag-load-error">
          The bag could not be loaded.
        </p>
      ) : null}
      {approved.error !== null ? (
        <p role="alert" data-testid="bag-error">
          {approved.error}
        </p>
      ) : null}
      {BAG_LAYERS.map((layer) => {
        const rows = references.filter((reference) => reference.layer === layer);
        return (
          <Card key={layer} heading={layerLabel(layer)} data-testid={`bag-layer-${layer}`}>
            {rows.length === 0 ? (
              <p className="muted">No rows in this layer.</p>
            ) : (
              <ul className="stack" data-gap="4">
                {rows.map((reference) => (
                  <BagRow key={reference.key} reference={reference} onDecide={handleDecide} />
                ))}
              </ul>
            )}
          </Card>
        );
      })}
      <NoteForm agentKey={key} />
      {approved.dialog}
    </div>
  );
}

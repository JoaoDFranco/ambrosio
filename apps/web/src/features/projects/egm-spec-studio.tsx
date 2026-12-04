// SPDX-License-Identifier: Apache-2.0
/** Spec studio: five stages from bootstrap to drift report, with deduplicated decision cards and a spec lock. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { sha256Hex } from '@ambrosio/kernel';
import type { EgmCommand, EgmJobEvent } from '@ambrosio/schemas';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router';

import {
  useEgmDriftReport,
  useEgmJob,
  useEgmJobEvents,
  useRunEgmCommand,
  type RunEgmCommandVariables,
} from '../../api/hooks/projects-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';

export const EGM_STAGES = ['bootstrap', 'draft', 'review', 'resolve', 'drift report'] as const;

type DecisionOutcome = 'accepted' | 'rejected' | 'amended';

export type DecisionCard = {
  readonly id: string;
  readonly clauseId: string;
  readonly kind: string;
  readonly severity: string;
  readonly findingIds: readonly string[];
  readonly headline: string;
  readonly summary: string;
  readonly sources: readonly string[];
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Reads one finding event detail: a merged card as JSON, or plain text shown as a headline. */
export function parseFinding(detail: string | undefined, index: number): DecisionCard | null {
  if (detail === undefined || detail.length === 0) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(detail);
    if (typeof raw === 'object' && raw !== null) {
      const record = raw as Readonly<Record<string, unknown>>;
      const ids = Array.isArray(record['findingIds'])
        ? record['findingIds'].filter((id): id is string => typeof id === 'string')
        : [];
      const clauseId = text(record['clauseId']) ?? `finding-${index}`;
      const sources = Array.isArray(record['L2'])
        ? record['L2'].flatMap((entry: unknown) =>
            typeof entry === 'object' && entry !== null
              ? [text((entry as Readonly<Record<string, unknown>>)['text']) ?? '']
              : [],
          )
        : [];
      return {
        id: ids[0] ?? clauseId,
        clauseId,
        kind: text(record['kind']) ?? 'finding',
        severity: text(record['severity']) ?? 'unknown',
        findingIds: ids.length > 0 ? ids : [clauseId],
        headline: text(record['L0']) ?? clauseId,
        summary: text(record['L1']) ?? '',
        sources: sources.filter((source) => source.length > 0),
      };
    }
  } catch {
    // Plain text detail falls through to a headline-only card.
  }
  return {
    id: `finding-${index}`,
    clauseId: `finding-${index}`,
    kind: 'finding',
    severity: 'unknown',
    findingIds: [`finding-${index}`],
    headline: detail,
    summary: '',
    sources: [],
  };
}

/** Merges cards that name the same clause and kind so a clause is decided once. */
export function dedupeCards(events: readonly EgmJobEvent[]): readonly DecisionCard[] {
  const merged = new Map<string, DecisionCard>();
  events.forEach((event, index) => {
    if (event.type !== 'finding') {
      return;
    }
    const card = parseFinding(event.detail, index);
    if (card === null) {
      return;
    }
    const key = `${card.clauseId}:${card.kind}`;
    const existing = merged.get(key);
    merged.set(
      key,
      existing === undefined
        ? card
        : {
            ...existing,
            findingIds: [...new Set([...existing.findingIds, ...card.findingIds])],
            sources: [...existing.sources, ...card.sources],
          },
    );
  });
  return [...merged.values()];
}

type DecisionCardViewProps = {
  readonly card: DecisionCard;
  readonly outcome: DecisionOutcome | undefined;
  readonly onDecide: (outcome: DecisionOutcome) => void;
};

function DecisionCardView({ card, outcome, onDecide }: DecisionCardViewProps): React.JSX.Element {
  const [level, setLevel] = useState<0 | 1 | 2>(0);
  return (
    <Card as="article" heading={card.headline} data-testid={`egm-decision-${card.id}`}>
      <div className="cluster" data-gap="2">
        <Badge>{card.kind}</Badge>
        <Badge tone="warning">{card.severity}</Badge>
        {outcome !== undefined ? <Badge tone="info">{outcome}</Badge> : null}
      </div>
      {level >= 1 ? <p>{card.summary}</p> : null}
      {level >= 2 ? (
        <ul>
          {card.sources.map((source) => (
            <li key={source}>{source}</li>
          ))}
        </ul>
      ) : null}
      <div className="cluster" data-gap="2">
        <Button
          size="sm"
          onClick={() => {
            setLevel(level === 2 ? 0 : ((level + 1) as 1 | 2));
          }}
        >
          {level === 2 ? 'Collapse' : 'More'}
        </Button>
        {(['accepted', 'rejected', 'amended'] as const).map((choice) => (
          <Button
            key={choice}
            size="sm"
            data-testid={`egm-decision-${card.id}-${choice}`}
            aria-pressed={outcome === choice}
            onClick={() => {
              onDecide(choice);
            }}
          >
            {choice}
          </Button>
        ))}
      </div>
    </Card>
  );
}

type TrackedJob = {
  readonly id: string;
  readonly command: EgmCommand;
  readonly specSha256?: string;
};

export function EgmSpecStudio(): React.JSX.Element {
  const params = useParams();
  const projectSlug = params['projectSlug'] ?? '';
  const run = useRunEgmCommand();
  const [stage, setStage] = useState(1);
  const [workItemId, setWorkItemId] = useState('');
  const [repoSlug, setRepoSlug] = useState('');
  const [specMarkdown, setSpecMarkdown] = useState('');
  const [targetFiles, setTargetFiles] = useState('');
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [job, setJob] = useState<TrackedJob | undefined>();
  const [reviewJobId, setReviewJobId] = useState<string | undefined>();
  const [decisions, setDecisions] = useState<Readonly<Record<string, DecisionOutcome>>>({});
  const [reviewDone, setReviewDone] = useState(false);
  const [lockedSha, setLockedSha] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const handledRef = useRef<string | undefined>(undefined);

  const jobQuery = useEgmJob(job?.id);
  const events = useEgmJobEvents(reviewJobId, () => {
    setError('The review findings stream failed; findings may be missing. Run the review again.');
  });
  const drift = useEgmDriftReport(lockedSha);
  const cards = useMemo(() => dedupeCards(events), [events]);

  const jobData = jobQuery.data;
  useEffect(() => {
    if (job === undefined || jobData === undefined || handledRef.current === job.id) {
      return;
    }
    if (jobData.status === 'failed') {
      handledRef.current = job.id;
      setError(
        `The ${job.command} stage failed${jobData.errorCode === null ? '' : `: ${jobData.errorCode}`}.`,
      );
      return;
    }
    if (jobData.status !== 'succeeded') {
      return;
    }
    handledRef.current = job.id;
    switch (job.command) {
      case 'bootstrap':
        setSessionId(jobData.sessionId ?? undefined);
        setStage(2);
        break;
      case 'brainstorm':
        break;
      case 'draft':
        setStage(3);
        break;
      case 'review':
        setReviewDone(true);
        setStage(4);
        break;
      case 'resolve':
        if (job.specSha256 !== undefined) {
          setLockedSha(job.specSha256);
        }
        setStage(5);
        break;
      default: {
        const exhaustive: never = job.command;
        throw new Error(`Unhandled command ${String(exhaustive)}`);
      }
    }
  }, [job, jobData]);

  const start = async (variables: RunEgmCommandVariables): Promise<string | undefined> => {
    setError(undefined);
    try {
      const started = await run.mutateAsync(variables);
      setJob({
        id: started.id,
        command: variables.command,
        ...('specSha256' in variables.request ? { specSha256: variables.request.specSha256 } : {}),
      });
      return started.id;
    } catch {
      setError(`The ${variables.command} stage could not be started.`);
      return undefined;
    }
  };

  const decide = (card: DecisionCard, outcome: DecisionOutcome): void => {
    setDecisions({ ...decisions, [card.id]: outcome });
  };
  const allDecided = reviewDone && cards.every((card) => decisions[card.id] !== undefined);

  const lock = async (): Promise<void> => {
    if (sessionId === undefined) {
      return;
    }
    const specSha256 = sha256Hex(specMarkdown);
    const resolved = cards.flatMap((card) => {
      const outcome = decisions[card.id];
      return outcome === undefined
        ? []
        : card.findingIds.map((findingId) => ({ findingId, outcome }));
    });
    await start({
      command: 'resolve',
      request: { sessionId, specSha256, decisions: resolved },
    });
  };

  return (
    <div className="stack" data-gap="4" data-testid="egm-studio">
      <h1>Spec studio: {projectSlug}</h1>
      <ol className="cluster" data-gap="2" aria-label="Stages">
        {EGM_STAGES.map((name, index) => (
          <li key={name}>
            <Button
              size="sm"
              data-testid={`egm-stage-${index + 1}`}
              aria-current={stage === index + 1 ? 'step' : undefined}
              onClick={() => {
                setStage(index + 1);
              }}
            >
              {index + 1}. {name}
            </Button>
          </li>
        ))}
      </ol>
      {error !== undefined ? (
        <p role="alert" data-testid="egm-error">
          {error}
        </p>
      ) : null}
      {stage === 1 ? (
        <Card heading="Bootstrap">
          <label className="stack" data-gap="1">
            <span className="field-label">Work item id</span>
            <Input
              data-testid="egm-work-item"
              value={workItemId}
              onChange={(event) => {
                setWorkItemId(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Repository</span>
            <Input
              data-testid="egm-repo"
              value={repoSlug}
              onChange={(event) => {
                setRepoSlug(event.target.value);
              }}
            />
          </label>
          <Button
            variant="primary"
            data-testid="egm-run-bootstrap"
            disabled={workItemId.length === 0 || repoSlug.length === 0}
            loading={run.isPending}
            onClick={() => {
              void start({ command: 'bootstrap', request: { workItemId, repoSlug } });
            }}
          >
            Bootstrap
          </Button>
        </Card>
      ) : null}
      {stage === 2 ? (
        <Card heading="Draft">
          <Button
            variant="primary"
            data-testid="egm-run-draft"
            disabled={sessionId === undefined}
            loading={run.isPending}
            onClick={() => {
              if (sessionId !== undefined) {
                void start({ command: 'draft', request: { sessionId } });
              }
            }}
          >
            Draft spec
          </Button>
        </Card>
      ) : null}
      {stage === 3 ? (
        <Card heading="Review">
          <label className="stack" data-gap="1">
            <span className="field-label">Spec markdown</span>
            <Textarea
              data-testid="egm-spec"
              value={specMarkdown}
              onChange={(event) => {
                setSpecMarkdown(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">Target files, one relative path per line</span>
            <Textarea
              data-testid="egm-files"
              value={targetFiles}
              onChange={(event) => {
                setTargetFiles(event.target.value);
              }}
            />
          </label>
          <Button
            variant="primary"
            data-testid="egm-run-review"
            disabled={sessionId === undefined || specMarkdown.trim().length === 0}
            loading={run.isPending}
            onClick={() => {
              const files = targetFiles
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => line.length > 0);
              if (sessionId !== undefined && files.length > 0) {
                void start({
                  command: 'review',
                  request: { sessionId, specMarkdown, targetRepoFiles: files },
                }).then((id) => {
                  setReviewJobId(id);
                });
              }
            }}
          >
            Review
          </Button>
        </Card>
      ) : null}
      {stage === 4 ? (
        <div className="stack" data-gap="3">
          {cards.length === 0 ? <p className="muted">No findings to decide.</p> : null}
          {cards.map((card) => (
            <DecisionCardView
              key={card.id}
              card={card}
              outcome={decisions[card.id]}
              onDecide={(outcome) => {
                decide(card, outcome);
              }}
            />
          ))}
          <Button
            variant="primary"
            data-testid="egm-lock"
            disabled={!allDecided || sessionId === undefined}
            loading={run.isPending}
            onClick={() => {
              void lock();
            }}
          >
            Lock spec
          </Button>
        </div>
      ) : null}
      {stage === 5 ? (
        <Card heading="Drift report" data-testid="egm-drift">
          {lockedSha !== undefined ? (
            <p>
              Locked spec <code data-testid="egm-locked-sha">{lockedSha}</code>
            </p>
          ) : (
            <p className="muted">Lock a spec to see its drift report.</p>
          )}
          <ul className="stack" data-gap="1">
            {(drift.data?.entries ?? []).map((entry) => {
              switch (entry.kind) {
                case 'unimplemented':
                  return (
                    <li key={`u-${entry.clauseId}`} data-testid="egm-drift-unimplemented">
                      Unimplemented clause {entry.clauseId}: {entry.missingSymbols.join(', ')}
                    </li>
                  );
                case 'undocumented_scope':
                  return (
                    <li key={`s-${entry.symbol}`} data-testid="egm-drift-undocumented">
                      Undocumented {entry.symbolKind} {entry.symbol}
                      {entry.path === undefined ? '' : ` in ${entry.path}`}
                    </li>
                  );
                default: {
                  const exhaustive: never = entry;
                  return exhaustive;
                }
              }
            })}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}

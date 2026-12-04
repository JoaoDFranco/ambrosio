// SPDX-License-Identifier: Apache-2.0
/** Signal inbox: action cards with five choices, read-only triage evidence and the always-ignore proposal. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { sha256Hex } from '@ambrosio/kernel';
import {
  NamespacedKeySchema,
  SIGNAL_MUTE_CHOICES,
  type SignalItem,
  type SignalMuteChoice,
  type SignalWorkflowRule,
  validate,
} from '@ambrosio/schemas';
import { useState } from 'react';

import {
  useIgnoreSignal,
  useProceedSignal,
  usePutSignalRules,
  useSignalRules,
  useSignals,
} from '../../api/hooks/federation-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';

export const SIGNAL_SUMMARY_WORD_LIMIT = 28;
const CONSECUTIVE_IGNORES_FOR_PROPOSAL = 2;

const MUTE_LABELS: Readonly<Record<SignalMuteChoice, string>> = {
  '24h': 'Mute 24 hours',
  '7d': 'Mute 7 days',
  always: 'Always ignore similar',
};

export function clampWords(text: string, limit: number): string {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  return words.length <= limit ? words.join(' ') : words.slice(0, limit).join(' ');
}

/** Groups signals that share a connector, topic and recommended workflow. */
export function patternKey(item: SignalItem): string {
  return [
    item.card.connectorId,
    item.card.topicOrChannel,
    item.card.triage.recommendedWorkflowKey,
  ].join('|');
}

type Proposal = {
  readonly key: string;
  readonly topic: string;
};

type SignalCardProps = {
  readonly item: SignalItem;
  readonly busy: boolean;
  readonly onRun: (item: SignalItem) => void;
  readonly onRunKey: (item: SignalItem, workflowKey: string) => void;
  readonly onPark: (item: SignalItem) => void;
  readonly onIgnore: (item: SignalItem) => void;
  readonly onMute: (item: SignalItem, mute: SignalMuteChoice) => void;
};

function SignalCard({
  item,
  busy,
  onRun,
  onRunKey,
  onPark,
  onIgnore,
  onMute,
}: SignalCardProps): React.JSX.Element {
  const [muteOpen, setMuteOpen] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [workflowKey, setWorkflowKey] = useState('');
  const keyValid = validate(NamespacedKeySchema, workflowKey.trim()).ok;
  const { card } = item;
  const triage = card.triage;
  const offers = (prefix: string): boolean =>
    card.actions.some((action) => action === prefix || action.startsWith(`${prefix}:`));
  return (
    <Card as="article" data-testid={`signal-card-${item.id}`} heading={card.topicOrChannel}>
      <div className="cluster" data-gap="2">
        <Badge tone={item.priority === 'P0_critical' ? 'danger' : 'info'}>{item.priority}</Badge>
        {triage.uncertain ? <Badge tone="warning">uncertain</Badge> : null}
      </div>
      <p data-testid={`signal-summary-${item.id}`}>
        {clampWords(triage.summarySte100, SIGNAL_SUMMARY_WORD_LIMIT)}
      </p>
      <dl className="stack" data-gap="1" data-testid={`signal-evidence-${item.id}`}>
        <div>
          <dt>Classifier</dt>
          <dd>{triage.classifierTier}</dd>
        </div>
        <div>
          <dt>Matched project</dt>
          <dd>{triage.matchedProjectSlug}</dd>
        </div>
        <div>
          <dt>Confidence</dt>
          <dd>{triage.cMin.toFixed(2)}</dd>
        </div>
        <div>
          <dt>Recommended workflow</dt>
          <dd>{triage.recommendedWorkflowKey}</dd>
        </div>
      </dl>
      <p>{card.promptQuestion}</p>
      <div className="cluster" data-gap="2">
        <Button
          variant="primary"
          size="sm"
          data-testid="signal-choice-run"
          disabled={busy || !offers('run')}
          onClick={() => {
            onRun(item);
          }}
        >
          Launch recommended workflow
        </Button>
        <Button
          size="sm"
          data-testid="signal-choice-choose_workflow"
          disabled={busy || !offers('choose_workflow')}
          aria-expanded={pickOpen}
          onClick={() => {
            setPickOpen(!pickOpen);
          }}
        >
          Choose another workflow
        </Button>
        <Button
          size="sm"
          data-testid="signal-choice-park_in_hub"
          disabled={busy || !offers('park_in_hub')}
          onClick={() => {
            onPark(item);
          }}
        >
          Park in project hub
        </Button>
        <Button
          size="sm"
          data-testid="signal-choice-ignore_once"
          disabled={busy || !offers('ignore_once')}
          onClick={() => {
            onIgnore(item);
          }}
        >
          Ignore once
        </Button>
        <Button
          size="sm"
          data-testid="signal-choice-mute_rule"
          aria-expanded={muteOpen}
          disabled={busy || !offers('mute_rule')}
          onClick={() => {
            setMuteOpen(!muteOpen);
          }}
        >
          Mute
        </Button>
      </div>
      {pickOpen ? (
        <div className="cluster" data-gap="2">
          <label className="stack" data-gap="1">
            <span className="field-label">Workflow key</span>
            <Input
              data-testid={`signal-workflow-key-${item.id}`}
              value={workflowKey}
              onChange={(event) => {
                setWorkflowKey(event.target.value);
              }}
            />
          </label>
          <Button
            size="sm"
            variant="primary"
            data-testid={`signal-workflow-run-${item.id}`}
            disabled={busy || !keyValid}
            onClick={() => {
              onRunKey(item, workflowKey.trim());
            }}
          >
            Run workflow
          </Button>
        </div>
      ) : null}
      {muteOpen ? (
        <div className="cluster" data-gap="2">
          {SIGNAL_MUTE_CHOICES.map((choice) => (
            <Button
              key={choice}
              size="sm"
              data-testid={`signal-mute-${choice}`}
              disabled={busy}
              onClick={() => {
                onMute(item, choice);
              }}
            >
              {MUTE_LABELS[choice]}
            </Button>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

export function SignalInboxPage(): React.JSX.Element {
  const signals = useSignals({ status: 'new', limit: 50 });
  const rules = useSignalRules();
  const proceed = useProceedSignal();
  const ignore = useIgnoreSignal();
  const putRules = usePutSignalRules();
  const [ignoreCounts, setIgnoreCounts] = useState<Readonly<Record<string, number>>>({});
  const [proposal, setProposal] = useState<Proposal | undefined>();
  const [message, setMessage] = useState<string | undefined>();

  const items = signals.data?.items ?? [];
  const busy = proceed.isPending || ignore.isPending;

  const reset = (item: SignalItem): void => {
    setIgnoreCounts({ ...ignoreCounts, [patternKey(item)]: 0 });
  };

  const guarded = async (action: () => Promise<unknown>): Promise<boolean> => {
    setMessage(undefined);
    try {
      await action();
      return true;
    } catch {
      setMessage('The signal could not be updated.');
      return false;
    }
  };

  const handleRun = (item: SignalItem): void => {
    const choice =
      item.card.actions.find((action) => action.startsWith('run:')) ??
      `run:${item.card.triage.recommendedWorkflowKey}`;
    void guarded(() => proceed.mutateAsync({ id: item.id, choice })).then((ok) => {
      if (ok) {
        reset(item);
      }
    });
  };

  const handlePark = (item: SignalItem): void => {
    void guarded(() => proceed.mutateAsync({ id: item.id, choice: 'park_in_hub' })).then((ok) => {
      if (ok) {
        reset(item);
      }
    });
  };

  const handleRunKey = (item: SignalItem, workflowKey: string): void => {
    void guarded(() => proceed.mutateAsync({ id: item.id, choice: `run:${workflowKey}` })).then(
      (ok) => {
        if (ok) {
          reset(item);
        }
      },
    );
  };

  const handleIgnore = (item: SignalItem): void => {
    void guarded(() => ignore.mutateAsync({ id: item.id })).then((ok) => {
      if (!ok) {
        return;
      }
      const key = patternKey(item);
      const next = (ignoreCounts[key] ?? 0) + 1;
      setIgnoreCounts({ ...ignoreCounts, [key]: next });
      if (next >= CONSECUTIVE_IGNORES_FOR_PROPOSAL) {
        setProposal({ key, topic: item.card.topicOrChannel });
      }
    });
  };

  const handleMute = (item: SignalItem, mute: SignalMuteChoice): void => {
    void guarded(() => ignore.mutateAsync({ id: item.id, mute })).then((ok) => {
      if (ok) {
        reset(item);
      }
    });
  };

  const confirmProposal = (): void => {
    if (proposal === undefined) {
      return;
    }
    const existing = rules.data?.items ?? [];
    const rule: SignalWorkflowRule = {
      id: `always-ignore-${sha256Hex(proposal.key).slice(0, 12)}`,
      priorityOrder:
        existing.reduce((highest, entry) => Math.max(highest, entry.priorityOrder), 0) + 1,
      match: { topicGlob: proposal.topic },
      policy: 'ignore',
      allowFocusBreak: false,
      createdBy: 'auto_proposal',
    };
    void guarded(() => putRules.mutateAsync({ rules: [...existing, rule] })).then((ok) => {
      if (ok) {
        setProposal(undefined);
        setIgnoreCounts({ ...ignoreCounts, [proposal.key]: 0 });
      }
    });
  };

  return (
    <div className="stack" data-gap="4" data-testid="signals-page">
      <h1>Signals</h1>
      {proposal !== undefined ? (
        <div role="status" className="banner" data-testid="signal-always-ignore">
          You ignored {proposal.topic} twice in a row. Add a rule to always ignore similar signals?{' '}
          <Button
            size="sm"
            variant="primary"
            data-testid="signal-always-ignore-confirm"
            loading={putRules.isPending}
            onClick={confirmProposal}
          >
            Add rule
          </Button>
          <Button
            size="sm"
            data-testid="signal-always-ignore-dismiss"
            onClick={() => {
              setProposal(undefined);
            }}
          >
            Not now
          </Button>
        </div>
      ) : null}
      {message !== undefined ? (
        <p role="alert" data-testid="signals-error">
          {message}
        </p>
      ) : null}
      {signals.isLoading ? <Skeleton /> : null}
      {signals.isError ? <p role="alert">Signals could not be loaded.</p> : null}
      {!signals.isLoading && !signals.isError && items.length === 0 ? (
        <EmptyState title="No new signals" description="Nothing needs a decision right now." />
      ) : null}
      {items.map((item) => (
        <SignalCard
          key={item.id}
          item={item}
          busy={busy}
          onRun={handleRun}
          onRunKey={handleRunKey}
          onPark={handlePark}
          onIgnore={handleIgnore}
          onMute={handleMute}
        />
      ))}
    </div>
  );
}

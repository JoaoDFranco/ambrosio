// SPDX-License-Identifier: Apache-2.0
/** Signal rules: priority, match, focus-break permission and mute expiry with edit and delete. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { SIGNAL_POLICIES, type SignalPolicy, type SignalWorkflowRule } from '@ambrosio/schemas';
import { useState } from 'react';

import { usePutSignalRules, useSignalRules } from '../../api/hooks/federation-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';

/** Only a rule that asks immediately can break focus. */
export function canBreakFocus(policy: SignalPolicy): boolean {
  return policy === 'P0_ask_now';
}

export function describeMatch(match: SignalWorkflowRule['match']): string {
  const parts: string[] = [];
  if (match.connectorKind !== undefined) {
    parts.push(`connector ${match.connectorKind}`);
  }
  if (match.topicGlob !== undefined) {
    parts.push(`topic ${match.topicGlob}`);
  }
  if (match.eventTypes !== undefined) {
    parts.push(`events ${match.eventTypes.join(', ')}`);
  }
  if (match.severities !== undefined) {
    parts.push(`severity ${match.severities.join(', ')}`);
  }
  if (match.serviceTags !== undefined) {
    parts.push(`services ${match.serviceTags.join(', ')}`);
  }
  if (match.repoSlugs !== undefined) {
    parts.push(`repositories ${match.repoSlugs.join(', ')}`);
  }
  if (match.excludeBots === true) {
    parts.push('bots excluded');
  }
  return parts.length === 0 ? 'matches everything' : parts.join('; ');
}

type RuleEditorProps = {
  readonly rule: SignalWorkflowRule;
  readonly saving: boolean;
  readonly onSave: (rule: SignalWorkflowRule) => void;
  readonly onCancel: () => void;
};

function RuleEditor({ rule, saving, onSave, onCancel }: RuleEditorProps): React.JSX.Element {
  const [policy, setPolicy] = useState<SignalPolicy>(rule.policy);
  const [allowFocusBreak, setAllowFocusBreak] = useState(rule.allowFocusBreak);
  const [muteUntil, setMuteUntil] = useState(rule.muteUntil ?? '');
  const focusAllowed = canBreakFocus(policy);

  const save = (): void => {
    const rest = Object.fromEntries(
      Object.entries(rule).filter(([key]) => key !== 'muteUntil'),
    ) as typeof rule;
    onSave({
      ...rest,
      policy,
      allowFocusBreak: focusAllowed && allowFocusBreak,
      ...(muteUntil.trim().length > 0 ? { muteUntil: muteUntil.trim() } : {}),
    });
  };

  return (
    <div className="stack" data-gap="2" data-testid={`signal-rule-editor-${rule.id}`}>
      <label className="stack" data-gap="1">
        <span className="field-label">Priority</span>
        <select
          className="input"
          data-testid="signal-rule-policy"
          value={policy}
          onChange={(event) => {
            const next = event.target.value as SignalPolicy;
            setPolicy(next);
            if (!canBreakFocus(next)) {
              setAllowFocusBreak(false);
            }
          }}
        >
          {SIGNAL_POLICIES.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="cluster" data-gap="2">
        <input
          type="checkbox"
          data-testid="signal-rule-focus"
          checked={focusAllowed && allowFocusBreak}
          disabled={!focusAllowed}
          onChange={(event) => {
            setAllowFocusBreak(event.target.checked);
          }}
        />
        <span>Allow this rule to break focus (P0 rules only)</span>
      </label>
      <label className="stack" data-gap="1">
        <span className="field-label">Muted until (ISO time, empty for none)</span>
        <Input
          data-testid="signal-rule-mute"
          value={muteUntil}
          onChange={(event) => {
            setMuteUntil(event.target.value);
          }}
        />
      </label>
      <div className="cluster" data-gap="2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" data-testid="signal-rule-save" loading={saving} onClick={save}>
          Save
        </Button>
      </div>
    </div>
  );
}

export function SignalRulesPage(): React.JSX.Element {
  const rules = useSignalRules();
  const put = usePutSignalRules();
  const [editingId, setEditingId] = useState<string | undefined>();
  const [message, setMessage] = useState<string | undefined>();

  const items = [...(rules.data?.items ?? [])].sort((a, b) => a.priorityOrder - b.priorityOrder);

  const write = async (next: readonly SignalWorkflowRule[]): Promise<void> => {
    setMessage(undefined);
    try {
      await put.mutateAsync({ rules: [...next] });
      setEditingId(undefined);
    } catch {
      setMessage('The rules could not be saved.');
    }
  };

  return (
    <div className="stack" data-gap="4" data-testid="signal-rules">
      <h1>Signal rules</h1>
      {message !== undefined ? <p role="alert">{message}</p> : null}
      {rules.isLoading ? <Skeleton /> : null}
      {rules.isError ? <p role="alert">Rules could not be loaded.</p> : null}
      {!rules.isLoading && !rules.isError && items.length === 0 ? (
        <EmptyState title="No rules" description="Signals use the default policy." />
      ) : null}
      {items.map((rule) => (
        <Card
          key={rule.id}
          as="article"
          heading={rule.policy}
          data-testid={`signal-rule-${rule.id}`}
        >
          <p>{describeMatch(rule.match)}</p>
          <div className="cluster" data-gap="2">
            <Badge tone={rule.allowFocusBreak ? 'warning' : 'neutral'}>
              {rule.allowFocusBreak ? 'May break focus' : 'Held during focus'}
            </Badge>
            {rule.muteUntil !== undefined ? (
              <Badge tone="info">Muted until {rule.muteUntil}</Badge>
            ) : null}
            {rule.createdBy === 'auto_proposal' ? <Badge>Proposed automatically</Badge> : null}
          </div>
          {editingId === rule.id ? (
            <RuleEditor
              rule={rule}
              saving={put.isPending}
              onCancel={() => {
                setEditingId(undefined);
              }}
              onSave={(updated) => {
                void write(items.map((entry) => (entry.id === updated.id ? updated : entry)));
              }}
            />
          ) : (
            <div className="cluster" data-gap="2">
              <Button
                size="sm"
                data-testid={`signal-rule-edit-${rule.id}`}
                onClick={() => {
                  setEditingId(rule.id);
                }}
              >
                Edit
              </Button>
              <Button
                size="sm"
                data-testid={`signal-rule-delete-${rule.id}`}
                onClick={() => {
                  void write(items.filter((entry) => entry.id !== rule.id));
                }}
              >
                Delete
              </Button>
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}

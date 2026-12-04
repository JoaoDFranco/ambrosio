// SPDX-License-Identifier: Apache-2.0
/** Agent requests for a work item and how the proposed plan honours each one. */

/* eslint-disable react-refresh/only-export-components -- request evaluation is shared with the plan page */

import { assertNever } from '@ambrosio/kernel';
import type { AgentRequestResponse, OrchestrationPlan } from '@ambrosio/schemas';
import { useState } from 'react';

import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';

export type AgentRequestMode = AgentRequestResponse['mode'];

export type AgentRequestOutcome =
  'included' | 'waived' | 'violation' | 'honoured' | 'not_honoured' | 'preferred' | 'not_preferred';

const MODE_OPTIONS: readonly { readonly value: AgentRequestMode; readonly label: string }[] = [
  { value: 'require', label: 'Require' },
  { value: 'exclude', label: 'Exclude' },
  { value: 'prefer', label: 'Prefer' },
];

function isAgentRequestMode(value: string): value is AgentRequestMode {
  return value === 'require' || value === 'exclude' || value === 'prefer';
}

export function planUsesAgent(plan: OrchestrationPlan, agentKey: string): boolean {
  return plan.steps.some((step) => step.blueprint.split('@')[0] === agentKey);
}

export function evaluateAgentRequest(
  request: AgentRequestResponse,
  plan: OrchestrationPlan,
): AgentRequestOutcome {
  const used = planUsesAgent(plan, request.agentKey);
  switch (request.mode) {
    case 'require': {
      if (used) {
        return 'included';
      }
      const waived =
        request.waivedInPlan ||
        (plan.waivers ?? []).some((waiver) => waiver.agent === request.agentKey);
      return waived ? 'waived' : 'violation';
    }
    case 'exclude':
      return used ? 'not_honoured' : 'honoured';
    case 'prefer':
      return used ? 'preferred' : 'not_preferred';
    default:
      return assertNever(request.mode);
  }
}

export function countAgentRequestViolations(
  requests: readonly AgentRequestResponse[],
  plan: OrchestrationPlan,
): number {
  return requests.filter((request) => evaluateAgentRequest(request, plan) === 'violation').length;
}

function outcomeLabel(outcome: AgentRequestOutcome): string {
  switch (outcome) {
    case 'included':
      return 'included in the plan';
    case 'waived':
      return 'waived in the plan';
    case 'violation':
      return 'required but missing from the plan';
    case 'honoured':
      return 'left out of the plan';
    case 'not_honoured':
      return 'excluded but still in the plan';
    case 'preferred':
      return 'preferred and used';
    case 'not_preferred':
      return 'preferred but not used';
    default:
      return assertNever(outcome);
  }
}

function outcomeTone(outcome: AgentRequestOutcome): BadgeTone {
  switch (outcome) {
    case 'included':
    case 'honoured':
    case 'preferred':
      return 'success';
    case 'waived':
    case 'not_preferred':
      return 'neutral';
    case 'violation':
      return 'danger';
    case 'not_honoured':
      return 'warning';
    default:
      return assertNever(outcome);
  }
}

export type AgentRequestsProps = {
  readonly requests: readonly AgentRequestResponse[];
  readonly plan: OrchestrationPlan;
  readonly agentKeyOptions: readonly string[];
  readonly adding: boolean;
  readonly onAdd: (input: { readonly agentKey: string; readonly mode: AgentRequestMode }) => void;
};

export function AgentRequests({
  requests,
  plan,
  agentKeyOptions,
  adding,
  onAdd,
}: AgentRequestsProps): React.JSX.Element {
  const [mode, setMode] = useState<AgentRequestMode>('require');
  const [agentKey, setAgentKey] = useState('');
  const trimmedKey = agentKey.trim();

  return (
    <section
      className="stack"
      data-gap="3"
      data-testid="plan-agent-requests"
      aria-label="Agent requests"
    >
      <h3>Agent requests</h3>
      {requests.length === 0 ? (
        <p className="muted">No agent requests for this work item.</p>
      ) : (
        <ul className="stack work-list" data-gap="2">
          {requests.map((request, index) => {
            const outcome = evaluateAgentRequest(request, plan);
            return (
              <li
                key={request.id}
                className="work-row cluster"
                data-gap="2"
                data-testid={`agent-request-${index}`}
              >
                <Badge>{request.mode}</Badge>
                <strong>{request.agentKey}</strong>
                <Badge tone={outcomeTone(outcome)}>{outcomeLabel(outcome)}</Badge>
                {outcome === 'violation' ? (
                  <span role="alert" data-testid={`agent-request-violation-${index}`}>
                    Approval is blocked until the plan includes this agent or the request is
                    removed.
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="cluster"
        data-gap="2"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmedKey.length === 0) {
            return;
          }
          onAdd({ agentKey: trimmedKey, mode });
          setAgentKey('');
        }}
      >
        <Select
          label="Mode"
          data-testid="agent-request-mode"
          options={MODE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
          value={mode}
          onValueChange={(value) => {
            if (isAgentRequestMode(value)) {
              setMode(value);
            }
          }}
        />
        <Field label="Agent key">
          <Input
            list="agent-request-keys"
            value={agentKey}
            data-testid="agent-request-key"
            onChange={(event) => {
              setAgentKey(event.target.value);
            }}
          />
        </Field>
        <datalist id="agent-request-keys">
          {agentKeyOptions.map((key) => (
            <option key={key} value={key} />
          ))}
        </datalist>
        <Button
          type="submit"
          variant="primary"
          disabled={adding || trimmedKey.length === 0}
          data-testid="agent-request-add"
        >
          Add request
        </Button>
      </form>
    </section>
  );
}

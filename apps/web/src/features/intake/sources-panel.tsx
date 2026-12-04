// SPDX-License-Identifier: Apache-2.0
/** Intake sources read so far, with tool suggestions that can only be approved for read access. */

/* eslint-disable react-refresh/only-export-components -- notice constants are shared with tests */

import { assertNever } from '@ambrosio/kernel';
import type { IntakeRunResponse, IntakeToolResponse } from '@ambrosio/schemas';

import { ReferenceChips } from '../../components/ai/reference-chips';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';

export type IntakeSource = IntakeRunResponse['sources'][number];

export const RESTRICTED_SOURCE_LABEL = 'skipped: restricted';
export const WRITE_TOOL_NOTICE = 'write tools are never allowed during intake';

export type SourcesPanelProps = {
  readonly sources: readonly IntakeSource[];
  readonly tools: readonly IntakeToolResponse[];
  readonly onDecideTool: (toolId: string, decision: 'approved' | 'denied') => void;
  readonly decidingToolId?: string | undefined;
};

function sourceStatusTone(status: IntakeSource['status']): BadgeTone {
  switch (status) {
    case 'read':
      return 'success';
    case 'skipped':
      return 'neutral';
    case 'failed':
      return 'danger';
    default:
      return assertNever(status);
  }
}

function sourceStatusLabel(status: IntakeSource['status']): string {
  switch (status) {
    case 'read':
      return 'read';
    case 'skipped':
      return 'skipped';
    case 'failed':
      return 'failed';
    default:
      return assertNever(status);
  }
}

function toolStatusTone(status: IntakeToolResponse['status']): BadgeTone {
  switch (status) {
    case 'suggested':
      return 'info';
    case 'approved':
      return 'success';
    case 'denied':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function capabilityAllowsApproval(capability: IntakeToolResponse['capability']): boolean {
  switch (capability) {
    case 'read':
      return true;
    case 'write':
    case 'unknown':
      return false;
    default:
      return assertNever(capability);
  }
}

function SourceRow({
  source,
  index,
}: {
  readonly source: IntakeSource;
  readonly index: number;
}): React.JSX.Element {
  if (source.classification === 'restricted') {
    return (
      <li
        className="work-row stack"
        data-gap="1"
        data-testid={`intake-source-restricted-${index}`}
        data-restricted="true"
      >
        <span className="muted">{source.kind}</span>
        <Badge tone="neutral">{RESTRICTED_SOURCE_LABEL}</Badge>
      </li>
    );
  }
  return (
    <li className="work-row stack" data-gap="1" data-testid={`intake-source-${source.ref}`}>
      <div className="cluster" data-gap="2">
        <Badge tone="neutral">{source.kind}</Badge>
        <strong>{source.tool ?? source.ref}</strong>
        <Badge tone={sourceStatusTone(source.status)}>{sourceStatusLabel(source.status)}</Badge>
      </div>
      {source.query !== undefined ? <p className="muted">{source.query}</p> : null}
      <ReferenceChips
        references={[{ kind: 'source', label: source.ref, sourceId: source.ref, resolved: true }]}
        onOpen={() => undefined}
      />
    </li>
  );
}

function ToolSuggestion({
  tool,
  onDecide,
  deciding,
}: {
  readonly tool: IntakeToolResponse;
  readonly onDecide: SourcesPanelProps['onDecideTool'];
  readonly deciding: boolean;
}): React.JSX.Element {
  const approvable = capabilityAllowsApproval(tool.capability) && tool.status === 'suggested';
  return (
    <li className="work-row stack" data-gap="1" data-testid={`intake-tool-suggestion-${tool.id}`}>
      <div className="cluster" data-gap="2">
        <strong>
          {tool.server} / {tool.tool}
        </strong>
        <Badge tone="neutral">{tool.capability}</Badge>
        <Badge tone={toolStatusTone(tool.status)}>{tool.status}</Badge>
      </div>
      {tool.status === 'suggested' ? (
        <div className="cluster" data-gap="2">
          <Button
            size="sm"
            variant="primary"
            disabled={!approvable || deciding}
            data-testid={`intake-tool-approve-${tool.id}`}
            onClick={() => {
              onDecide(tool.id, 'approved');
            }}
          >
            Approve
          </Button>
          <Button
            size="sm"
            disabled={deciding}
            data-testid={`intake-tool-deny-${tool.id}`}
            onClick={() => {
              onDecide(tool.id, 'denied');
            }}
          >
            Deny
          </Button>
          {capabilityAllowsApproval(tool.capability) ? null : (
            <span className="muted" data-testid={`intake-tool-notice-${tool.id}`}>
              {WRITE_TOOL_NOTICE}
            </span>
          )}
        </div>
      ) : null}
    </li>
  );
}

export function SourcesPanel({
  sources,
  tools,
  onDecideTool,
  decidingToolId,
}: SourcesPanelProps): React.JSX.Element {
  return (
    <section className="stack" data-gap="3" data-testid="intake-sources" aria-label="Sources">
      <h3>Sources</h3>
      {sources.length === 0 ? (
        <p className="muted">No sources read yet.</p>
      ) : (
        <ul className="stack work-list" data-gap="2">
          {sources.map((source, index) => (
            <SourceRow key={`${source.kind}:${source.ref}`} source={source} index={index} />
          ))}
        </ul>
      )}
      {tools.length > 0 ? (
        <>
          <h4>Tool suggestions</h4>
          <ul className="stack work-list" data-gap="2">
            {tools.map((tool) => (
              <ToolSuggestion
                key={tool.id}
                tool={tool}
                onDecide={onDecideTool}
                deciding={decidingToolId === tool.id}
              />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

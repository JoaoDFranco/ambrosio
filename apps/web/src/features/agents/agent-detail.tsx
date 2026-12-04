// SPDX-License-Identifier: Apache-2.0
/** Agent detail: manifest, permission diff against locked policy, version pin and flavour overlay. */

import type { AgentResponse } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';

import { usePinAgent, useAgent } from '../../api/hooks/blueprints';
import { usePutPackageFlavour } from '../../api/hooks/packs';
import { DiffView } from '../../components/ai/diff-view';
import { parseUnifiedDiff, type ParsedDiff } from '../../components/ai/unified-diff';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';
import { useWorkspacePath } from '../../lib/workspace-path';
import { buildFlavourDiff, defaultFlavourText, parseFlavourText } from './flavour-overlay';

export type AgentDetailProps = {
  readonly agentKey?: string;
};

function requestedPermissions(agent: AgentResponse): readonly string[] {
  if (agent.permissionDiff !== undefined) {
    return agent.permissionDiff.requested;
  }
  const permissions = agent.manifest.spec.permissions;
  return [
    ...permissions.shell.map((value) => `shell:${value}`),
    ...permissions.mcp.map((value) => `mcp:${value}`),
    ...(permissions.network ? ['network'] : []),
  ];
}

function diffOf(text: string): ParsedDiff | undefined {
  const parsed = parseUnifiedDiff(text);
  return parsed.ok ? parsed.value : undefined;
}

type PermissionDiffProps = { readonly agent: AgentResponse };

function PermissionDiff({ agent }: PermissionDiffProps): React.JSX.Element {
  const requested = requestedPermissions(agent);
  const denied = new Set(agent.permissionDiff?.denied ?? []);
  const granted = new Set(agent.permissionDiff?.granted ?? []);
  const checked = agent.permissionDiff !== undefined;
  const scripts = agent.manifest.spec.permissions.scripts;
  const scriptsTrusted =
    agent.trust === 'trusted' && agent.trustedVersion === agent.manifest.metadata.version;
  return (
    <section className="stack" data-gap="3" data-testid="agent-permission-diff">
      <h2>Permissions</h2>
      <p className="muted">
        Requested permissions are compared with the locked policy caps. The caps cannot be relaxed
        here.
      </p>
      <table className="table">
        <caption className="sr-only">Requested permissions against the locked policy</caption>
        <thead>
          <tr>
            <th scope="col">Permission</th>
            <th scope="col">Outcome</th>
          </tr>
        </thead>
        <tbody>
          {requested.map((permission) => {
            const outcome = denied.has(permission)
              ? 'denied'
              : granted.has(permission)
                ? 'granted'
                : 'unchecked';
            const label =
              checked && outcome === 'unchecked' ? 'not reported by the locked policy' : null;
            return (
              <tr
                key={permission}
                data-testid={`agent-permission-row-${permission}`}
                data-state={outcome}
              >
                <td>{permission}</td>
                <td>
                  <Badge
                    tone={
                      outcome === 'denied'
                        ? 'danger'
                        : outcome === 'granted'
                          ? 'success'
                          : 'warning'
                    }
                  >
                    {outcome === 'denied'
                      ? 'denied by locked policy'
                      : outcome === 'granted'
                        ? 'within the cap'
                        : (label ?? 'not checked against the locked policy')}
                  </Badge>
                </td>
              </tr>
            );
          })}
          {scripts.map((script) => (
            <tr
              key={`script:${script}`}
              data-testid={`agent-script-${script}`}
              data-state={scriptsTrusted ? 'enabled' : 'disabled'}
            >
              <td>script {script}</td>
              <td>
                <Badge tone={scriptsTrusted ? 'success' : 'warning'}>
                  {scriptsTrusted ? 'enabled for this trusted version' : 'disabled until trusted'}
                </Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

type FlavourEditorProps = { readonly agent: AgentResponse };

function FlavourEditor({ agent }: FlavourEditorProps): React.JSX.Element {
  const key = agent.manifest.metadata.key;
  const saved = useMemo(() => agent.flavourOverlay ?? '', [agent.flavourOverlay]);
  const putFlavour = usePutPackageFlavour();
  const [text, setText] = useState(
    saved !== '' ? saved : defaultFlavourText(key, agent.manifest.metadata.version),
  );
  const [previewed, setPreviewed] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'saved'; text: string } | null>(null);

  const previewText = previewed === null ? null : buildFlavourDiff(saved, previewed);
  const diff = previewText === null ? undefined : diffOf(previewText);
  const ready = previewed !== null && previewed === text && previewText !== null;

  const preview = (): void => {
    const parsed = parseFlavourText(text);
    if (!parsed.ok) {
      setMessage({ kind: 'error', text: parsed.error.message });
      return;
    }
    setMessage(null);
    setPreviewed(text);
  };

  const save = (): void => {
    const parsed = parseFlavourText(text);
    if (!parsed.ok) {
      setMessage({ kind: 'error', text: parsed.error.message });
      return;
    }
    void putFlavour
      .mutateAsync({ key, overlay: parsed.value })
      .then(() => {
        setMessage({ kind: 'saved', text: 'Overlay saved. The package files did not change.' });
      })
      .catch((cause: unknown) => {
        setMessage({
          kind: 'error',
          text: cause instanceof Error ? cause.message : 'The overlay was rejected.',
        });
      });
  };

  return (
    <section className="stack" data-gap="3" data-testid="agent-flavour-editor">
      <h2>Flavour</h2>
      <p className="muted">
        A flavour overlay tunes tone and strictness without editing the package. Saving writes the
        overlay only.
      </p>
      <label className="stack" data-gap="2">
        <span className="field-label">Flavour overlay</span>
        <Textarea
          className="flavour-editor-text"
          data-testid="agent-flavour-text"
          rows={12}
          spellCheck={false}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setMessage(null);
          }}
        />
      </label>
      <div className="cluster" data-gap="2">
        <Button size="sm" data-testid="agent-flavour-preview" onClick={preview}>
          Preview changes
        </Button>
        <Button
          size="sm"
          variant="primary"
          data-testid="agent-flavour-save"
          disabled={!ready}
          loading={putFlavour.isPending}
          onClick={save}
        >
          Save overlay
        </Button>
      </div>
      {previewed !== null && previewText === null ? (
        <p className="muted" data-testid="agent-flavour-unchanged">
          No changes to save.
        </p>
      ) : null}
      {diff !== undefined ? (
        <div data-testid="agent-flavour-diff">
          <DiffView diff={diff} headSha="overlay" findings={[]} onSelectFinding={noop} />
        </div>
      ) : null}
      {message !== null ? (
        <p
          role={message.kind === 'error' ? 'alert' : 'status'}
          data-testid={message.kind === 'error' ? 'agent-flavour-error' : 'agent-flavour-saved'}
        >
          {message.text}
        </p>
      ) : null}
    </section>
  );
}

function noop(): void {
  return undefined;
}

export function AgentDetail({ agentKey }: AgentDetailProps): React.JSX.Element {
  const params = useParams();
  const key = agentKey ?? params['key'];
  const workspacePath = useWorkspacePath();
  const agentQuery = useAgent(key);
  const pin = usePinAgent();
  const [pinError, setPinError] = useState<string | null>(null);

  if (agentQuery.isLoading) {
    return (
      <div data-testid="agent-detail" aria-busy="true">
        <Skeleton />
      </div>
    );
  }
  const agent = agentQuery.data;
  if (agent === undefined) {
    return (
      <div data-testid="agent-detail">
        <EmptyState
          title="Agent not found"
          description="The agent could not be loaded."
          testId="agent-detail-missing"
        />
      </div>
    );
  }

  const metadata = agent.manifest.metadata;
  const card = agent.manifest.spec.card;
  const update = agent.update;
  const updateDiff = update === undefined ? undefined : diffOf(update.diff);

  const pinVersion = (version: string): void => {
    setPinError(null);
    void pin.mutateAsync({ key: metadata.key, version }).catch((cause: unknown) => {
      setPinError(cause instanceof Error ? cause.message : 'The version could not be pinned.');
    });
  };

  return (
    <div className="stack" data-gap="6" data-testid="agent-detail">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>{metadata.key}</h1>
        <span className="muted">v{metadata.version}</span>
        <Badge tone={agent.trust === 'trusted' ? 'success' : 'warning'} data-testid="agent-trust">
          {agent.trust}
        </Badge>
        <Link to={workspacePath(`agents/${encodeURIComponent(metadata.key)}/bag`)}>Bag</Link>
        <Link to={workspacePath('catalogue')}>Catalogue</Link>
      </header>

      <Card heading="Manifest">
        <div className="stack" data-gap="2" data-testid="agent-manifest">
          <p>{metadata.description}</p>
          <p className="muted">License: {metadata.license}</p>
          <p className="muted">Content hash: {metadata.contentHash}</p>
          <div>
            <strong>Inputs</strong>
            <ul data-testid="agent-inputs">
              {card.inputs.map((schemaId) => (
                <li key={schemaId}>{schemaId}</li>
              ))}
            </ul>
          </div>
          <div>
            <strong>Outputs</strong>
            <ul data-testid="agent-outputs">
              {card.outputs.map((schemaId) => (
                <li key={schemaId}>{schemaId}</li>
              ))}
            </ul>
          </div>
        </div>
      </Card>

      <PermissionDiff agent={agent} />

      <section className="stack" data-gap="3" aria-label="Version">
        <h2>Version</h2>
        <div className="cluster" data-gap="3">
          <Badge tone={agent.pinned ? 'info' : 'neutral'}>
            {agent.pinned ? `Pinned to ${metadata.version}` : 'Not pinned'}
          </Badge>
          <Button
            size="sm"
            data-testid="agent-pin"
            disabled={agent.pinned}
            loading={pin.isPending}
            onClick={() => {
              pinVersion(metadata.version);
            }}
          >
            Pin {metadata.version}
          </Button>
        </div>
        {update !== undefined ? (
          <div className="stack" data-gap="3" data-testid="agent-update-diff">
            <p>Version {update.version} is available.</p>
            <DiffView
              diff={updateDiff}
              headSha={update.version}
              findings={[]}
              onSelectFinding={noop}
            />
            <Button
              size="sm"
              data-testid="agent-pin-update"
              onClick={() => {
                pinVersion(update.version);
              }}
            >
              Pin {update.version}
            </Button>
          </div>
        ) : null}
        {pinError !== null ? (
          <p role="alert" data-testid="agent-pin-error">
            {pinError}
          </p>
        ) : null}
      </section>

      <FlavourEditor agent={agent} />
    </div>
  );
}

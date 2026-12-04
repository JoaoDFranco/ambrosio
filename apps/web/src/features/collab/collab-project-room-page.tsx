// SPDX-License-Identifier: Apache-2.0
/** Collaborative project room: members, leases, brought agents, access rules, chat and the audit ledger. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { canonicalJson, hashPayload } from '@ambrosio/kernel';
import {
  ACL_PERMISSIONS,
  AclRuleSchema,
  COLLAB_ROLES,
  RESOURCE_KINDS,
  validate,
  type AclPermission,
  type AclRuleShape,
  type CollabAuditResponse,
  type IntentLeaseShape,
  type ResourceKind,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { useParams } from 'react-router';

import {
  useAcquireCollabLease,
  useCollabAudit,
  useCollabMembers,
  useCollabRoom,
  usePutCollabAcl,
  useReleaseCollabLease,
} from '../../api/hooks/federation-v2';
import { ChatPanel } from '../../components/ai/chat-panel';
import { useChatSession } from '../../components/ai/use-chat-session';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { useApprovedWrite } from '../catalogue/approved-write';

type LedgerEntry = CollabAuditResponse['entries'][number];

/** Orders rules the way the service does so the approved payload hash matches. */
export function sortRules(rules: readonly AclRuleShape[]): readonly AclRuleShape[] {
  return [...rules].sort((left, right) => {
    const a = canonicalJson(left);
    const b = canonicalJson(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Counts the access-rule updates recorded in the ledger; the next update is checked against it. */
export function aclRevision(entries: readonly LedgerEntry[]): number {
  return entries.filter((entry) => entry.kind === 'acl_update').length;
}

/** Rules carried by the latest access-rule update, when the ledger recorded them. */
export function latestLedgerRules(entries: readonly LedgerEntry[]): readonly AclRuleShape[] {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry?.kind !== 'acl_update' ||
      typeof entry.payload !== 'object' ||
      entry.payload === null
    ) {
      continue;
    }
    const rules = (entry.payload as Readonly<Record<string, unknown>>)['rules'];
    if (Array.isArray(rules)) {
      const parsed = rules.flatMap((rule: unknown) => {
        const checked = validate(AclRuleSchema, rule);
        return checked.ok ? [checked.value] : [];
      });
      return parsed;
    }
  }
  return [];
}

export function distinctAgentPackages(entries: readonly LedgerEntry[]): readonly string[] {
  return [
    ...new Set(
      entries.flatMap((entry) => (entry.agentPackageKey === null ? [] : [entry.agentPackageKey])),
    ),
  ];
}

/** Describes the rules added to and removed from the known current rules. */
export function describeAclDiff(
  current: readonly AclRuleShape[],
  next: readonly AclRuleShape[],
): string {
  const before = new Set(current.map((rule) => canonicalJson(rule)));
  const after = new Set(next.map((rule) => canonicalJson(rule)));
  const added = next.filter((rule) => !before.has(canonicalJson(rule)));
  const removed = current.filter((rule) => !after.has(canonicalJson(rule)));
  const line = (sign: string, rule: AclRuleShape): string =>
    `${sign} ${rule.effect} ${rule.principal} on ${rule.resourceKind} ${rule.pattern}: ${rule.permissions.join(', ')}`;
  const lines = [
    ...added.map((rule) => line('+', rule)),
    ...removed.map((rule) => line('-', rule)),
  ];
  return lines.length === 0 ? 'No rule changes.' : lines.join('\n');
}

type AclEditorProps = {
  readonly roomId: string;
  readonly projectId: string | undefined;
  readonly baseRevision: number;
  readonly initialRules: readonly AclRuleShape[];
};

function AclEditor({
  roomId,
  projectId,
  baseRevision,
  initialRules,
}: AclEditorProps): React.JSX.Element {
  const put = usePutCollabAcl();
  const approved = useApprovedWrite();
  const [rules, setRules] = useState<readonly AclRuleShape[]>(initialRules);
  const [principal, setPrincipal] = useState('role:reader');
  const [effect, setEffect] = useState<'allow' | 'deny'>('allow');
  const [resourceKind, setResourceKind] = useState<ResourceKind>('path');
  const [pattern, setPattern] = useState('');
  const [permissions, setPermissions] = useState<readonly AclPermission[]>(['read']);

  const toggle = (permission: AclPermission): void => {
    setPermissions(
      permissions.includes(permission)
        ? permissions.filter((entry) => entry !== permission)
        : [...permissions, permission],
    );
  };

  const addRule = (): void => {
    const candidate: AclRuleShape = {
      principal,
      effect,
      resourceKind,
      pattern: pattern.trim(),
      permissions: [...permissions],
    };
    if (!validate(AclRuleSchema, candidate).ok) {
      return;
    }
    setRules([...rules, candidate]);
    setPattern('');
  };

  const save = (): void => {
    if (projectId === undefined) {
      return;
    }
    const sorted = sortRules(rules);
    const payload = { projectId, rules: sorted };
    approved.request({
      action: 'collab.acl.update',
      destination: projectId,
      summary: `Replace the access rules of this room with ${sorted.length} rule${sorted.length === 1 ? '' : 's'}.\n${describeAclDiff(initialRules, sorted)}`,
      payload,
      run: async (approvalId) => {
        await put.mutateAsync({
          roomId,
          request: {
            rules: [...sorted],
            baseRevision,
            payloadHash: hashPayload(payload),
            approvalId,
          },
        });
      },
    });
  };

  const formValid =
    pattern.trim().length > 0 &&
    permissions.length > 0 &&
    /^(role:[a-z]+|user:.+)$/.test(principal);

  return (
    <Card heading="Access rules" data-testid="collab-acl-editor">
      <p className="muted">Deny rules are checked before allow rules.</p>
      <ul className="stack" data-gap="1" data-testid="collab-acl-rules">
        {rules.map((rule, index) => (
          <li key={`${canonicalJson(rule)}-${index}`} className="cluster" data-gap="2">
            <Badge tone={rule.effect === 'deny' ? 'danger' : 'success'}>{rule.effect}</Badge>
            <span>
              {rule.principal} on {rule.resourceKind} <code>{rule.pattern}</code>:{' '}
              {rule.permissions.join(', ')}
            </span>
            <Button
              size="sm"
              data-testid={`collab-acl-remove-${index}`}
              onClick={() => {
                setRules(rules.filter((_, position) => position !== index));
              }}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div className="stack" data-gap="2">
        <label className="stack" data-gap="1">
          <span className="field-label">Principal</span>
          <Input
            data-testid="collab-acl-principal"
            list="collab-principals"
            value={principal}
            onChange={(event) => {
              setPrincipal(event.target.value);
            }}
          />
          <datalist id="collab-principals">
            {COLLAB_ROLES.map((role) => (
              <option key={role} value={`role:${role}`} />
            ))}
          </datalist>
        </label>
        <label className="stack" data-gap="1">
          <span className="field-label">Effect</span>
          <select
            className="input"
            data-testid="collab-acl-effect"
            value={effect}
            onChange={(event) => {
              setEffect(event.target.value === 'deny' ? 'deny' : 'allow');
            }}
          >
            <option value="allow">allow</option>
            <option value="deny">deny</option>
          </select>
        </label>
        <label className="stack" data-gap="1">
          <span className="field-label">Resource kind</span>
          <select
            className="input"
            data-testid="collab-acl-kind"
            value={resourceKind}
            onChange={(event) => {
              setResourceKind(event.target.value as ResourceKind);
            }}
          >
            {RESOURCE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
        <label className="stack" data-gap="1">
          <span className="field-label">Pattern</span>
          <Input
            data-testid="collab-acl-pattern"
            value={pattern}
            onChange={(event) => {
              setPattern(event.target.value);
            }}
          />
        </label>
        <fieldset className="cluster" data-gap="2">
          <legend>Permissions</legend>
          {ACL_PERMISSIONS.map((permission) => (
            <label key={permission} className="cluster" data-gap="1">
              <input
                type="checkbox"
                checked={permissions.includes(permission)}
                onChange={() => {
                  toggle(permission);
                }}
              />
              <span>{permission}</span>
            </label>
          ))}
        </fieldset>
        {projectId === undefined ? (
          <p className="muted" data-testid="collab-acl-unknown-project">
            The project id is not known until the room has a ledger entry, so rules cannot be saved
            yet.
          </p>
        ) : null}
        <div className="cluster" data-gap="2">
          <Button data-testid="collab-acl-add" disabled={!formValid} onClick={addRule}>
            Add rule
          </Button>
          <Button
            variant="primary"
            data-testid="collab-acl-save"
            disabled={projectId === undefined}
            loading={put.isPending}
            onClick={save}
          >
            Review and save
          </Button>
        </div>
      </div>
      {approved.error !== null ? (
        <p role="alert" data-testid="collab-acl-error">
          {approved.error}
        </p>
      ) : null}
      {approved.dialog}
    </Card>
  );
}

export function CollabProjectRoomPage(): React.JSX.Element {
  const params = useParams();
  const roomId = params['roomId'];
  const room = useCollabRoom(roomId);
  const members = useCollabMembers(roomId, { limit: 100 });
  const audit = useCollabAudit(roomId, { limit: 100 });
  const acquire = useAcquireCollabLease();
  const release = useReleaseCollabLease();
  const chat = useChatSession('plan', roomId === undefined ? undefined : `room:${roomId}`);
  const [leases, setLeases] = useState<readonly IntentLeaseShape[]>([]);
  const [leaseRepo, setLeaseRepo] = useState('');
  const [leaseGlobs, setLeaseGlobs] = useState('');
  const [leaseError, setLeaseError] = useState<string | undefined>();

  if (roomId === undefined) {
    return <EmptyState title="No room selected" testId="collab-room" />;
  }
  if (room.isLoading) {
    return (
      <div data-testid="collab-room" aria-label="Loading room">
        <Skeleton />
      </div>
    );
  }
  if (room.isError || room.data === undefined) {
    return (
      <div data-testid="collab-room" role="alert">
        The room could not be loaded.
      </div>
    );
  }

  const entries = audit.data?.entries ?? [];
  const chain = audit.data?.chain;
  const agents = distinctAgentPackages(entries);
  const projectId = entries[0]?.projectId;

  const takeLease = async (): Promise<void> => {
    setLeaseError(undefined);
    try {
      const lease = await acquire.mutateAsync({
        roomId,
        request: {
          repoSlug: leaseRepo.trim(),
          fileGlobs: leaseGlobs
            .split(',')
            .map((glob) => glob.trim())
            .filter((glob) => glob.length > 0),
          astSymbols: [],
          dbTables: [],
        },
      });
      setLeases([...leases, lease]);
      setLeaseGlobs('');
    } catch {
      setLeaseError('The lease could not be acquired; another member may hold it.');
    }
  };

  const dropLease = async (id: string): Promise<void> => {
    setLeaseError(undefined);
    try {
      await release.mutateAsync(id);
      setLeases(leases.filter((lease) => lease.id !== id));
    } catch {
      setLeaseError('The lease could not be released.');
    }
  };

  return (
    <div className="stack" data-gap="4" data-testid="collab-room">
      <h1>{room.data.title}</h1>
      <p className="muted">Project {room.data.projectSlug}</p>
      <Card heading="Members" data-testid="collab-members">
        <ul className="stack" data-gap="1">
          {(members.data?.items ?? []).map((member) => (
            <li key={member.memberId} className="cluster" data-gap="2">
              <span>{member.memberId}</span>
              <Badge>{member.role}</Badge>
            </li>
          ))}
        </ul>
      </Card>
      <Card heading="Leases" data-testid="collab-leases">
        <p className="muted" data-testid="collab-leases-note">
          Only the leases you took in this view are shown.
        </p>
        <ul className="stack" data-gap="1">
          {leases.map((lease) => (
            <li
              key={lease.id}
              className="cluster"
              data-gap="2"
              data-testid={`collab-lease-${lease.id}`}
            >
              <span>
                {lease.repoSlug}: {lease.fileGlobs.join(', ')}
              </span>
              <span>Held by {lease.memberId}</span>
              <time dateTime={lease.expiresAt}>Expires {lease.expiresAt}</time>
              <Button
                size="sm"
                data-testid={`collab-lease-release-${lease.id}`}
                onClick={() => {
                  void dropLease(lease.id);
                }}
              >
                Release
              </Button>
            </li>
          ))}
        </ul>
        <div className="cluster" data-gap="2">
          <label className="stack" data-gap="1">
            <span className="field-label">Repository</span>
            <Input
              data-testid="collab-lease-repo"
              value={leaseRepo}
              onChange={(event) => {
                setLeaseRepo(event.target.value);
              }}
            />
          </label>
          <label className="stack" data-gap="1">
            <span className="field-label">File globs, comma separated</span>
            <Input
              data-testid="collab-lease-globs"
              value={leaseGlobs}
              onChange={(event) => {
                setLeaseGlobs(event.target.value);
              }}
            />
          </label>
          <Button
            data-testid="collab-lease-acquire"
            disabled={leaseRepo.trim().length === 0 || leaseGlobs.trim().length === 0}
            loading={acquire.isPending}
            onClick={() => {
              void takeLease();
            }}
          >
            Take lease
          </Button>
        </div>
        {leaseError !== undefined ? <p role="alert">{leaseError}</p> : null}
      </Card>
      <Card heading="Brought agents" data-testid="collab-agents">
        <p className="muted">
          A brought agent runs with the access both its sponsor and the room allow, and answers one
          turn per mention.
        </p>
        <ul>
          {agents.map((key) => (
            <li key={key}>{key}</li>
          ))}
        </ul>
      </Card>
      <AclEditor
        key={`${roomId}-${aclRevision(entries)}`}
        roomId={roomId}
        projectId={projectId}
        baseRevision={aclRevision(entries)}
        initialRules={latestLedgerRules(entries)}
      />
      <ChatPanel
        kind="plan"
        skill="collab-room"
        messages={chat.messages}
        status={chat.status}
        onSend={chat.send}
        onCancel={chat.cancel}
        {...(chat.error === undefined ? {} : { error: chat.error })}
      />
      <Card heading="Audit ledger" data-testid="collab-ledger">
        <div className="cluster" data-gap="2">
          <Button
            size="sm"
            data-testid="collab-verify"
            loading={audit.isFetching}
            onClick={() => {
              void audit.refetch();
            }}
          >
            Verify chain
          </Button>
          {chain !== undefined ? (
            <Badge tone={chain.verified ? 'success' : 'danger'} data-testid="collab-chain-status">
              {chain.verified
                ? 'Chain verified'
                : `Chain broken at entry ${chain.brokenAtSeq ?? 'unknown'}`}
            </Badge>
          ) : null}
        </div>
        <ol className="stack" data-gap="1">
          {entries.map((entry) => (
            <li key={entry.seq} data-testid={`collab-entry-${entry.seq}`}>
              #{entry.seq} {entry.kind} by {entry.humanSponsorId}
              {entry.agentPackageKey === null ? '' : ` via ${entry.agentPackageKey}`}
              <code> {entry.entryHash.slice(0, 12)}</code>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

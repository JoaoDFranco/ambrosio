// SPDX-License-Identifier: Apache-2.0
/** Settings: capability toggles by category, locked policies, typed settings, script trust and secret presence. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever } from '@ambrosio/kernel';
import {
  LOCKED_POLICY_KEYS,
  SETTINGS,
  SETTING_KEYS,
  TOGGLES,
  TOGGLE_CATEGORIES,
  type SettingKey,
  type ToggleCategory,
  type TogglesResponse,
} from '@ambrosio/schemas';
import { Lock } from 'lucide-react';
import { useState } from 'react';
import { useParams } from 'react-router';

import { getActiveWorkspaceSlug } from '../../api/workspace';
import { isApiError } from '../../api/errors';
import { useAgents, useTrustAgent } from '../../api/hooks/blueprints';
import { useSettings, useToggles, useUpdateSettings } from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { Switch } from '../../components/ui/switch';
import { useApprovedWrite } from '../catalogue/approved-write';

const CATEGORY_LABELS: Readonly<Record<ToggleCategory, string>> = {
  agents: 'Agents',
  knowledge: 'Knowledge',
  learning: 'Learning',
  tickets: 'Tickets',
  reviews: 'Reviews',
  runs: 'Runs',
  integrations: 'Integrations',
  models: 'Models',
  retrieval: 'Retrieval',
  safety: 'Safety',
  attention: 'Attention',
  federation: 'Federation',
  signals: 'Signals',
  ingestion: 'Ingestion',
  projects: 'Projects',
  library: 'Library',
  ui: 'Interface',
  evaluation: 'Evaluation',
  platform: 'Platform',
};

export function categoryLabel(category: ToggleCategory): string {
  return CATEGORY_LABELS[category];
}

const POLICY_DESCRIPTIONS: Readonly<Record<(typeof LOCKED_POLICY_KEYS)[number], string>> = {
  'policies.externalWrites.requireApproval':
    'Every external write needs an approval bound to its payload.',
  'policies.classification.blockRestricted': 'Restricted content never leaves this machine.',
  'policies.gates.preventRemoval': 'Quality gates cannot be removed.',
};

type SettingControl =
  | {
      readonly kind: 'integer';
      readonly minimum: number | undefined;
      readonly maximum: number | undefined;
    }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'choice'; readonly options: readonly string[] }
  | { readonly kind: 'structured' };

/** Chooses the editor for a setting from its schema; composite values stay read-only. */
export function controlFor(schema: unknown): SettingControl {
  const record = schema as Record<string, unknown>;
  if (record['type'] === 'integer' || record['type'] === 'number') {
    return {
      kind: 'integer',
      minimum: typeof record['minimum'] === 'number' ? record['minimum'] : undefined,
      maximum: typeof record['maximum'] === 'number' ? record['maximum'] : undefined,
    };
  }
  if (record['type'] === 'boolean') {
    return { kind: 'boolean' };
  }
  const anyOf = record['anyOf'];
  if (Array.isArray(anyOf)) {
    const options = anyOf.flatMap((member: unknown) => {
      const constant = (member as Record<string, unknown>)['const'];
      return typeof constant === 'string' ? [constant] : [];
    });
    if (options.length === anyOf.length && options.length > 0) {
      return { kind: 'choice', options };
    }
  }
  return { kind: 'structured' };
}

type ToggleRow = TogglesResponse['items'][number];

function problemText(error: unknown): string | null {
  if (!isApiError(error)) {
    return error === null ? null : 'The value could not be saved.';
  }
  return error.detail ?? error.title;
}

function isLockedToggle(row: ToggleRow): boolean {
  return row.locked || row.mode === 'locked_on' || TOGGLES[row.key].locked;
}

function SettingEditor({
  settingKey,
  current,
}: {
  readonly settingKey: SettingKey;
  readonly current: unknown;
}): React.JSX.Element {
  const update = useUpdateSettings();
  const control = controlFor(SETTINGS[settingKey].schema);
  const [draft, setDraft] = useState(
    typeof current === 'string' || typeof current === 'number' ? String(current) : '',
  );
  const error = problemText(update.error);

  const save = (value: unknown): void => {
    update.mutate({ values: { [settingKey]: value } });
  };

  switch (control.kind) {
    case 'integer':
      return (
        <div className="cluster" data-gap="2" data-wrap="true">
          <Field
            label={settingKey}
            hint={
              `${control.minimum === undefined ? '' : `min ${control.minimum}`}${control.maximum === undefined ? '' : ` max ${control.maximum}`}`.trim() ||
              undefined
            }
            {...(error === null ? {} : { error })}
          >
            <Input
              type="number"
              min={control.minimum}
              max={control.maximum}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
              data-testid={`setting-input-${settingKey}`}
            />
          </Field>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={draft.trim() === '' || update.isPending}
            data-testid={`setting-save-${settingKey}`}
            onClick={() => {
              save(Number(draft));
            }}
          >
            Save
          </Button>
        </div>
      );
    case 'boolean':
      return (
        <div className="stack" data-gap="1">
          <Switch
            label={settingKey}
            checked={current === true}
            onCheckedChange={save}
            data-testid={`setting-input-${settingKey}`}
          />
          {error === null ? null : <p role="alert">{error}</p>}
        </div>
      );
    case 'choice':
      return (
        <div className="stack" data-gap="1">
          <Select
            label={settingKey}
            value={typeof current === 'string' ? current : ''}
            options={control.options.map((value) => ({ value, label: value }))}
            onValueChange={save}
            data-testid={`setting-input-${settingKey}`}
          />
          {error === null ? null : <p role="alert">{error}</p>}
        </div>
      );
    case 'structured':
      return (
        <div className="stack" data-gap="1">
          <strong>{settingKey}</strong>
          <code data-testid={`setting-value-${settingKey}`}>{JSON.stringify(current)}</code>
        </div>
      );
    default:
      return assertNever(control);
  }
}

export type CredentialPresence = { readonly key: string; readonly present: boolean };

/** Keychain entry names of the settings that are stored in the keychain; none are today. */
export const KEYCHAIN_BACKED_SETTING_KEYS: readonly SettingKey[] = [];

export function keychainEntryName(slug: string, key: string): string {
  return `com.ambrosio.ws.${slug}.${key}`;
}

/** Shows toggles, locked policies, typed settings, script trust and keychain entry names. */
export function SettingsPage(): React.JSX.Element {
  const params = useParams();
  const slug = params['slug'] ?? getActiveWorkspaceSlug();
  const toggles = useToggles();
  const settings = useSettings();
  const agents = useAgents();
  const trust = useTrustAgent();
  const approved = useApprovedWrite();

  const items = toggles.data?.items ?? [];
  const untrusted = (agents.data?.pages ?? [])
    .flatMap((page) => page.items)
    .filter((agent) => agent.trust !== 'trusted');

  return (
    <div className="stack" data-gap="6" data-testid="settings-page">
      <h1>Settings</h1>

      <Card heading="Locked policies" data-testid="settings-policies">
        <ul className="stack" data-gap="2">
          {LOCKED_POLICY_KEYS.map((key) => (
            <li key={key} className="cluster" data-gap="2" data-testid={`setting-policy-${key}`}>
              <Lock aria-hidden="true" focusable="false" size={14} />
              <code>{key}</code>
              <span>{POLICY_DESCRIPTIONS[key]}</span>
              <Badge tone="neutral">locked by policy</Badge>
            </li>
          ))}
        </ul>
      </Card>

      {toggles.isLoading ? <Skeleton lines={4} /> : null}
      {toggles.isError ? <p role="alert">Capability toggles could not be loaded.</p> : null}
      {TOGGLE_CATEGORIES.map((category) => {
        const rows = items.filter((row) => TOGGLES[row.key].category === category);
        if (rows.length === 0) {
          return null;
        }
        return (
          <Card
            key={category}
            heading={categoryLabel(category)}
            data-testid={`settings-category-${category}`}
          >
            <ul className="stack" data-gap="3">
              {rows.map((row) => {
                const locked = isLockedToggle(row);
                return (
                  <li
                    key={row.key}
                    className="cluster"
                    data-gap="3"
                    data-wrap="true"
                    data-testid={`setting-toggle-${row.key}`}
                  >
                    {locked ? <Lock aria-label="Locked" focusable="false" size={14} /> : null}
                    <code>{row.key}</code>
                    <span className="muted">{TOGGLES[row.key].description}</span>
                    <Badge
                      tone={row.mode === 'on' || row.mode === 'locked_on' ? 'success' : 'neutral'}
                    >
                      {row.mode}
                    </Badge>
                    <span className="muted">set by {row.setByLayer}</span>
                    {locked ? <Badge tone="neutral">locked by policy</Badge> : null}
                  </li>
                );
              })}
            </ul>
          </Card>
        );
      })}

      <Card heading="Values" data-testid="settings-values">
        {settings.isLoading ? <Skeleton lines={3} /> : null}
        {settings.data !== undefined ? (
          <ul className="stack" data-gap="3">
            {SETTING_KEYS.map((key) => (
              <li key={key} data-testid={`setting-row-${key}`}>
                <SettingEditor settingKey={key} current={settings.data.values[key]} />
                <p className="muted">{SETTINGS[key].description}</p>
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <Card heading="Agent script trust" data-testid="settings-trust">
        <p className="muted">
          Scripts in agent packages stay disabled until trusted for one version.
        </p>
        {untrusted.length === 0 ? (
          <p className="muted">No agent versions are waiting for script trust.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {untrusted.map((agent) => (
              <li key={`${agent.key}@${agent.version}`} className="cluster" data-gap="3">
                <code>{`${agent.key}@${agent.version}`}</code>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid={`setting-trust-${agent.key}`}
                  onClick={() => {
                    approved.request({
                      action: 'agent.trust',
                      destination: agent.key,
                      summary: `Enable scripts of ${agent.key} version ${agent.version}.`,
                      payload: { key: agent.key, version: agent.version },
                      run: (approvalId) =>
                        trust.mutateAsync({ key: agent.key, version: agent.version, approvalId }),
                    });
                  }}
                >
                  Trust scripts
                </Button>
              </li>
            ))}
          </ul>
        )}
        {approved.error !== null ? <p role="alert">{approved.error}</p> : null}
      </Card>

      <Card heading="Secrets" data-testid="settings-secrets">
        <p className="muted">
          Secrets live in the system keychain. Only whether an entry exists is shown, never its
          value.
        </p>
        {slug === undefined ? (
          <p className="muted">Workspace context is required</p>
        ) : KEYCHAIN_BACKED_SETTING_KEYS.length === 0 ? (
          <p className="muted">No keychain entries are registered.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {KEYCHAIN_BACKED_SETTING_KEYS.map((key) => (
              <li key={key} className="cluster" data-gap="3" data-testid={`secret-${key}`}>
                <code>{keychainEntryName(slug, key)}</code>
                <Badge tone="neutral">presence not reported</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {approved.dialog}
    </div>
  );
}

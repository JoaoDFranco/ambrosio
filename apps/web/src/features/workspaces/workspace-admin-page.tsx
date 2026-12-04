// SPDX-License-Identifier: Apache-2.0
/** Workspace admin: integrations, repositories, routing, self-improvement and notifications. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever } from '@ambrosio/kernel';
import {
  BUILTIN_TICKET_PROVIDERS,
  SELF_IMPROVEMENT_CHECKBOX_KEYS,
  TOGGLES,
  type SelfImprovementCheckboxKey,
  type SelfImprovementMatrix,
} from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { isApiError } from '../../api/errors';
import {
  useHarnesses,
  usePreviewRouting,
  usePutSelfImprovementMatrix,
  useRoutingPolicy,
  useSelfImprovementMatrix,
} from '../../api/hooks/admin';
import { useSettings, useToggles, useUpdateSettings } from '../../api/hooks/platform';
import { useProjects, useUpdateProject } from '../../api/hooks/projects';
import { useTicketProvider } from '../../api/hooks/tickets';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Checkbox } from '../../components/ui/checkbox';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { useWorkspacePath } from '../../lib/workspace-path';

export const ADMIN_TAB_KEYS = [
  'integrations',
  'repositories',
  'routing',
  'self-improvement',
  'notifications',
] as const;
type AdminTabKey = (typeof ADMIN_TAB_KEYS)[number];

function tabLabel(key: AdminTabKey): string {
  switch (key) {
    case 'integrations':
      return 'Integrations';
    case 'repositories':
      return 'Repositories';
    case 'routing':
      return 'Harness and models';
    case 'self-improvement':
      return 'Self-improvement';
    case 'notifications':
      return 'Notifications';
    default:
      return assertNever(key);
  }
}

/** Providers a single project may select; adapter-declared providers are workspace-wide only. */
export const PROJECT_TICKET_PROVIDER_OPTIONS = BUILTIN_TICKET_PROVIDERS;

/** The fixed number of priority-1 banners shown per day. */
export const DAILY_BANNER_BUDGET = 2;

function improvementLabel(key: SelfImprovementCheckboxKey): string {
  switch (key) {
    case 'suggestSkills':
      return 'Suggest skills';
    case 'suggestSensors':
      return 'Suggest sensors';
    case 'suggestShellAliases':
      return 'Suggest shell aliases';
    case 'suggestHooks':
      return 'Suggest hooks';
    case 'autoRunTier3Harbor':
      return 'Run tier-3 harbor checks automatically';
    default:
      return assertNever(key);
  }
}

function problemText(error: unknown, fallback: string): string {
  if (isApiError(error)) {
    return error.detail ?? error.title;
  }
  return fallback;
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function quietHoursOf(
  value: unknown,
): { readonly startMinutes: number; readonly endMinutes: number } | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const startMinutes = record['startMinutes'];
  const endMinutes = record['endMinutes'];
  return typeof startMinutes === 'number' && typeof endMinutes === 'number'
    ? { startMinutes, endMinutes }
    : undefined;
}

export function minutesToClock(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export function clockToMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (match === null) {
    return null;
  }
  const hours = Number(match[1]);
  const rest = Number(match[2]);
  return hours < 24 && rest < 60 ? hours * 60 + rest : null;
}

function IntegrationsSection(): React.JSX.Element {
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const provider = useTicketProvider();
  const projects = useProjects();
  const updateProject = useUpdateProject();
  const [projectError, setProjectError] = useState<string | null>(null);
  const providerValue = settings.data?.values['tickets.provider'];
  const current = typeof providerValue === 'string' ? providerValue : undefined;
  const optionValues: readonly string[] =
    current === undefined || (BUILTIN_TICKET_PROVIDERS as readonly string[]).includes(current)
      ? BUILTIN_TICKET_PROVIDERS
      : [...BUILTIN_TICKET_PROVIDERS, current];
  const options = optionValues.map((value) => ({ value, label: value }));
  const projectOptions = PROJECT_TICKET_PROVIDER_OPTIONS.map((value) => ({ value, label: value }));

  return (
    <div className="stack" data-gap="4" data-testid="admin-integrations">
      <Card heading="Ticket provider">
        <p className="muted">A workspace uses zero or one ticket provider.</p>
        <Select
          label="Workspace provider"
          value={current ?? ''}
          options={options}
          onValueChange={(value) => {
            updateSettings.mutate({ values: { 'tickets.provider': value } });
          }}
          data-testid="admin-ticket-provider"
        />
        {updateSettings.isError ? (
          <p role="alert">
            {problemText(updateSettings.error, 'The provider could not be saved.')}
          </p>
        ) : null}
        {provider.data !== undefined ? (
          <ul
            className="cluster"
            data-gap="2"
            data-wrap="true"
            data-testid="admin-provider-readiness"
          >
            {(['boards', 'iterations', 'publish', 'search'] as const).map((capability) => (
              <li key={capability}>
                <Badge tone={provider.data.capabilities[capability] ? 'success' : 'neutral'}>
                  {`${capability}: ${provider.data.capabilities[capability] ? 'ready' : 'not available'}`}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </Card>
      <Card heading="Per-project override">
        {(projects.data?.items ?? []).length === 0 ? (
          <p className="muted">No projects yet.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {(projects.data?.items ?? []).map((project) => (
              <li
                key={project.slug}
                className="cluster"
                data-gap="3"
                data-testid={`admin-project-provider-${project.slug}`}
              >
                <span>{project.title}</span>
                <Select
                  label={`Provider for ${project.slug}`}
                  value={project.ticketProvider}
                  options={projectOptions}
                  onValueChange={(value) => {
                    setProjectError(null);
                    updateProject.mutate(
                      { projectSlug: project.slug, request: { ticketProvider: value } },
                      {
                        onError: (error) => {
                          setProjectError(problemText(error, 'The override could not be saved.'));
                        },
                      },
                    );
                  }}
                />
              </li>
            ))}
          </ul>
        )}
        {projectError !== null ? <p role="alert">{projectError}</p> : null}
      </Card>
    </div>
  );
}

type RegisteredRepo = {
  readonly projectSlug: string;
  readonly repoSlug: string;
  readonly path: string;
};

function RepositoriesSection(): React.JSX.Element {
  const projects = useProjects();
  const updateProject = useUpdateProject();
  const [projectSlug, setProjectSlug] = useState<string | undefined>(undefined);
  const [repoSlug, setRepoSlug] = useState('');
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<readonly RegisteredRepo[]>([]);
  const items = projects.data?.items ?? [];

  const submit = (): void => {
    if (projectSlug === undefined) {
      return;
    }
    setError(null);
    const existing = rows
      .filter((row) => row.projectSlug === projectSlug)
      .map((row) => ({ repoSlug: row.repoSlug, path: row.path }));
    const added = { repoSlug: repoSlug.trim(), path: path.trim() };
    updateProject.mutate(
      {
        projectSlug,
        request: {
          repos: [...existing.filter((repo) => repo.repoSlug !== added.repoSlug), added],
        },
      },
      {
        onSuccess: () => {
          setRows((previous) => [
            ...previous.filter(
              (row) => !(row.projectSlug === projectSlug && row.repoSlug === added.repoSlug),
            ),
            { projectSlug, ...added },
          ]);
          setRepoSlug('');
          setPath('');
        },
        onError: (cause) => {
          setError(problemText(cause, 'The repository could not be registered.'));
        },
      },
    );
  };

  return (
    <div className="stack" data-gap="4" data-testid="admin-repositories">
      <Card heading="Register a repository">
        <p className="muted">
          The service resolves the real path and pins it. A path that resolves into another
          workspace's repository is refused.
        </p>
        <div className="stack" data-gap="3">
          <Select
            label="Project"
            value={projectSlug ?? ''}
            options={items.map((project) => ({ value: project.slug, label: project.title }))}
            onValueChange={setProjectSlug}
            data-testid="admin-repo-project"
          />
          <Field label="Repository name">
            <Input
              value={repoSlug}
              onChange={(event) => {
                setRepoSlug(event.target.value);
              }}
              data-testid="admin-repo-slug"
            />
          </Field>
          <Field label="Path">
            <Input
              value={path}
              onChange={(event) => {
                setPath(event.target.value);
              }}
              data-testid="admin-repo-path"
            />
          </Field>
          <div>
            <Button
              type="button"
              variant="primary"
              disabled={
                projectSlug === undefined ||
                repoSlug.trim() === '' ||
                path.trim() === '' ||
                updateProject.isPending
              }
              data-testid="admin-repo-add"
              onClick={submit}
            >
              Register
            </Button>
          </div>
          {error !== null ? (
            <p role="alert" data-testid="admin-repo-error">
              {error}
            </p>
          ) : null}
        </div>
      </Card>
      {rows.length > 0 ? (
        <Card heading="Registered in this session" data-testid="admin-repo-rows">
          <ul className="stack" data-gap="2">
            {rows.map((row) => (
              <li key={`${row.projectSlug}:${row.repoSlug}`} className="cluster" data-gap="3">
                <strong>{row.repoSlug}</strong>
                <code>{row.path}</code>
                <span className="muted">{row.projectSlug}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}

function RoutingSection(): React.JSX.Element {
  const settings = useSettings();
  const harnesses = useHarnesses();
  const policy = useRoutingPolicy();
  const preview = usePreviewRouting();
  const [capability, setCapability] = useState('');
  const allowed = stringList(settings.data?.values['harness.allowed']);

  return (
    <div className="stack" data-gap="4" data-testid="admin-routing">
      <Card heading="Harnesses">
        <p className="muted">
          Allowed harnesses: {allowed.length === 0 ? 'none reported' : allowed.join(', ')}
        </p>
        <ul className="stack" data-gap="2">
          {(harnesses.data?.items ?? []).map((item) => (
            <li
              key={item.kind}
              className="cluster"
              data-gap="2"
              data-testid={`admin-harness-${item.kind}`}
            >
              <strong>{item.kind}</strong>
              <Badge tone={item.binaryFound ? 'success' : 'danger'}>
                {item.binaryFound ? 'installed' : 'missing'}
              </Badge>
              <Badge tone={item.versionCompatible ? 'success' : 'warning'}>
                {item.versionCompatible ? 'compatible' : 'incompatible'}
              </Badge>
              <Badge tone={item.authReady ? 'success' : 'warning'}>
                {item.authReady ? 'signed in' : 'not signed in'}
              </Badge>
            </li>
          ))}
        </ul>
      </Card>
      <Card heading="Model routing policy" data-testid="admin-routing-policy">
        <p className="cluster" data-gap="2">
          <Badge tone={policy.data?.airgapped === true ? 'warning' : 'neutral'}>
            {policy.data?.airgapped === true ? 'Air-gapped: local only' : 'Not air-gapped'}
          </Badge>
          <Badge tone={policy.data?.sidecar === true ? 'warning' : 'neutral'}>
            {policy.data?.sidecar === true ? 'Sidecar: local only' : 'No sidecar'}
          </Badge>
          <span className="muted">Local-first rules are read-only here.</span>
        </p>
        <ul className="stack" data-gap="1">
          {(policy.data?.rules ?? []).map((rule) => (
            <li key={rule.capability}>
              {rule.capability}: {rule.assignment.role}, {rule.assignment.reasoningTier},{' '}
              {rule.assignment.family.familyId}
            </li>
          ))}
        </ul>
      </Card>
      <Card heading="Author and critic pairing preview">
        <div className="cluster" data-gap="3" data-wrap="true">
          <Field label="Capability">
            <Input
              value={capability}
              onChange={(event) => {
                setCapability(event.target.value);
              }}
              data-testid="admin-preview-capability"
            />
          </Field>
          <Button
            type="button"
            variant="secondary"
            disabled={capability.trim() === '' || preview.isPending}
            data-testid="admin-preview-run"
            onClick={() => {
              preview.mutate({ capability: capability.trim() });
            }}
          >
            Preview
          </Button>
        </div>
        {preview.data !== undefined ? (
          <p data-testid="admin-preview-result">
            Author {preview.data.author.family.familyId}; critic{' '}
            {preview.data.critic === null ? 'none' : preview.data.critic.family.familyId}
            {preview.data.localOnly ? ' (local only)' : ''}
          </p>
        ) : null}
      </Card>
    </div>
  );
}

function SelfImprovementSection(): React.JSX.Element {
  const matrix = useSelfImprovementMatrix();
  const put = usePutSelfImprovementMatrix();

  return (
    <Card heading="Self-improvement matrix" data-testid="admin-self-improvement">
      {matrix.data !== undefined ? (
        <ul className="stack" data-gap="2">
          {SELF_IMPROVEMENT_CHECKBOX_KEYS.map((key) => (
            <li key={key}>
              <Checkbox
                label={improvementLabel(key)}
                checked={matrix.data[key]}
                onCheckedChange={(checked) => {
                  const next: SelfImprovementMatrix = { ...matrix.data, [key]: checked === true };
                  put.mutate(next);
                }}
                data-testid={`admin-improvement-${key}`}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">The matrix has not loaded.</p>
      )}
      {put.isError ? (
        <p role="alert">{problemText(put.error, 'The matrix could not be saved.')}</p>
      ) : null}
    </Card>
  );
}

function NotificationsSection(): React.JSX.Element {
  const toggles = useToggles();
  const settings = useSettings();
  const update = useUpdateSettings();
  const focusShield = toggles.data?.items.find((row) => row.key === 'attention.focusShield');
  const quiet = quietHoursOf(settings.data?.values['notification.quietHours']);
  const [start, setStart] = useState<string | null>(null);
  const [end, setEnd] = useState<string | null>(null);
  const startValue = start ?? (quiet === undefined ? '' : minutesToClock(quiet.startMinutes));
  const endValue = end ?? (quiet === undefined ? '' : minutesToClock(quiet.endMinutes));
  const startMinutes = clockToMinutes(startValue);
  const endMinutes = clockToMinutes(endValue);

  return (
    <div className="stack" data-gap="4" data-testid="admin-notifications">
      <Card heading="Quiet hours">
        <div className="cluster" data-gap="3" data-wrap="true">
          <Field label="Start (HH:MM)">
            <Input
              value={startValue}
              onChange={(event) => {
                setStart(event.target.value);
              }}
              data-testid="admin-quiet-start"
            />
          </Field>
          <Field label="End (HH:MM)">
            <Input
              value={endValue}
              onChange={(event) => {
                setEnd(event.target.value);
              }}
              data-testid="admin-quiet-end"
            />
          </Field>
          <Button
            type="button"
            variant="secondary"
            disabled={startMinutes === null || endMinutes === null || update.isPending}
            data-testid="admin-quiet-save"
            onClick={() => {
              if (startMinutes !== null && endMinutes !== null) {
                update.mutate({
                  values: { 'notification.quietHours': { startMinutes, endMinutes } },
                });
              }
            }}
          >
            Save
          </Button>
        </div>
        <Switch
          label="Show urgent banners as operating-system popups"
          checked={settings.data?.values['notification.osPopups'] === true}
          onCheckedChange={(checked) => {
            update.mutate({ values: { 'notification.osPopups': checked } });
          }}
          data-testid="admin-os-popups"
        />
        {update.isError ? (
          <p role="alert">{problemText(update.error, 'The setting could not be saved.')}</p>
        ) : null}
      </Card>
      <Card heading="Focus shield" data-testid="admin-focus-shield">
        <Switch
          label="Hold non-urgent notifications during focus blocks"
          checked={focusShield?.mode === 'on' || focusShield?.mode === 'locked_on'}
          disabled
          data-testid="admin-focus-shield-switch"
        />
        <p className="muted">
          {TOGGLES['attention.focusShield'].description}{' '}
          {focusShield?.locked === true || focusShield?.mode === 'locked_on'
            ? 'Locked by policy.'
            : 'Shown here read-only.'}
        </p>
      </Card>
      <Card heading="Daily budget" data-testid="admin-notification-budget">
        <p>
          At most {DAILY_BANNER_BUDGET} priority-1 banners are shown per day. This budget is fixed
          and cannot be changed.
        </p>
      </Card>
    </div>
  );
}

/** Tabbed workspace administration. */
export function WorkspaceAdminPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const [tab, setTab] = useState<AdminTabKey>('integrations');

  return (
    <div className="stack" data-gap="6" data-testid="workspace-admin">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Workspace admin</h1>
        <Link to={workspacePath('admin/local-models')}>Local models</Link>
      </header>
      <Tabs
        value={tab}
        onValueChange={(value) => {
          const next = ADMIN_TAB_KEYS.find((key) => key === value);
          if (next !== undefined) {
            setTab(next);
          }
        }}
      >
        <TabsList aria-label="Workspace admin sections">
          {ADMIN_TAB_KEYS.map((key) => (
            <TabsTrigger key={key} value={key} testId={`admin-tab-${key}`}>
              {tabLabel(key)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="integrations">
          <IntegrationsSection />
        </TabsContent>
        <TabsContent value="repositories">
          <RepositoriesSection />
        </TabsContent>
        <TabsContent value="routing">
          <RoutingSection />
        </TabsContent>
        <TabsContent value="self-improvement">
          <SelfImprovementSection />
        </TabsContent>
        <TabsContent value="notifications">
          <NotificationsSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}

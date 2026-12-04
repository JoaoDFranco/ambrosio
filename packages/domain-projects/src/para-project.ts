// SPDX-License-Identifier: Apache-2.0
// PARA project lifecycle: kinds, template presets, creation rules, archiving and the token-capped
// root index.

import {
  appError,
  err,
  estimateTokens,
  ok,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  PARA_KINDS,
  PROJECT_SLUG_PATTERN,
  PROJECT_TEMPLATES,
  type ParaKind,
  type ProjectTemplate,
  type TeamRoutingMode,
} from '@ambrosio/schemas';

export { PARA_KINDS, PROJECT_TEMPLATES };
export type { ParaKind, ProjectTemplate };

export type ParaProject = {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly paraKind: ParaKind;
  readonly template: ProjectTemplate;
  readonly ticketProvider: string;
  readonly teamRoutingMode: TeamRoutingMode;
  readonly archivedAt: string | null;
  readonly focus: boolean;
};

export type TemplatePreset = {
  readonly paraKind: ParaKind;
  /** `settings` means the provider comes from the caller's default provider. */
  readonly ticketProvider: string;
  readonly stages: readonly string[];
  readonly featureTag: boolean;
};

export const SETTINGS_PROVIDER = 'settings';

export const TEMPLATE_PRESETS: Readonly<Record<ProjectTemplate, TemplatePreset>> = {
  feature: {
    paraKind: 'project',
    ticketProvider: SETTINGS_PROVIDER,
    stages: ['plan', 'build', 'review', 'ship'],
    featureTag: true,
  },
  study: {
    paraKind: 'project',
    ticketProvider: 'none',
    stages: ['chapters', 'labs', 'review'],
    featureTag: false,
  },
  investigation: {
    paraKind: 'project',
    ticketProvider: 'none',
    stages: ['question', 'evidence', 'conclusion'],
    featureTag: false,
  },
  personal: {
    paraKind: 'area',
    ticketProvider: 'none',
    stages: ['notes'],
    featureTag: false,
  },
  ops: {
    paraKind: 'area',
    ticketProvider: 'local_md',
    stages: ['runbook', 'incident', 'follow-up'],
    featureTag: false,
  },
};

const LOCAL_ONLY_TEMPLATES: readonly ProjectTemplate[] = ['study', 'investigation', 'personal'];
const LOCAL_PROVIDERS: readonly string[] = ['none', 'local_md'];
const SLUG_REGEX = new RegExp(PROJECT_SLUG_PATTERN);

export type CreateProjectInput = {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly template: ProjectTemplate;
  readonly ticketProvider?: string;
  readonly defaultProvider: string;
};

/** Builds a project from a template; study-like templates never reach an external tracker. */
export function createProject(input: CreateProjectInput): Result<ParaProject, AppError> {
  if (!SLUG_REGEX.test(input.slug)) {
    return err(appError('validation_failed', 'project slug is not valid', { slug: input.slug }));
  }
  if (input.title.trim() === '') {
    return err(appError('validation_failed', 'project title must not be empty'));
  }
  const preset = TEMPLATE_PRESETS[input.template];
  const fallback =
    preset.ticketProvider === SETTINGS_PROVIDER ? input.defaultProvider : preset.ticketProvider;
  const provider = input.ticketProvider ?? fallback;
  if (LOCAL_ONLY_TEMPLATES.includes(input.template) && !LOCAL_PROVIDERS.includes(provider)) {
    return err(
      appError('validation_failed', 'this template accepts only the none or local_md provider', {
        template: input.template,
        ticketProvider: provider,
      }),
    );
  }
  return ok({
    id: input.id,
    slug: input.slug,
    title: input.title,
    paraKind: preset.paraKind,
    template: input.template,
    ticketProvider: provider,
    teamRoutingMode: 'personal_only',
    archivedAt: null,
    focus: false,
  });
}

/** Moves a project to the archive kind. Knowledge units are never touched. */
export function archiveProject(project: ParaProject, at: Date): ParaProject {
  return { ...project, paraKind: 'archive', archivedAt: toIso(at), focus: false };
}

/** True when the project counts toward work in progress. */
export function isActiveWip(project: ParaProject): boolean {
  return project.archivedAt === null && project.paraKind !== 'archive';
}

export const ROOT_INDEX_TOKEN_CAP = 800;

export type RootIndexEntry = {
  readonly title: string;
  readonly path: string;
  readonly summary: string;
  readonly priority: number;
};

export type RootIndex = {
  readonly markdown: string;
  readonly tokens: number;
  readonly truncated: readonly string[];
};

const INDEX_HEADER = '# Index';
const MORE_HEADER = '## More';

function fullLine(entry: RootIndexEntry): string {
  return `- [${entry.title}](${entry.path}): ${entry.summary}`;
}

function pointerLine(entry: RootIndexEntry): string {
  return `- [${entry.title}](${entry.path})`;
}

function renderIndex(full: readonly RootIndexEntry[], pointers: readonly RootIndexEntry[]): string {
  const lines = [INDEX_HEADER, '', ...full.map(fullLine)];
  if (pointers.length > 0) {
    lines.push('', MORE_HEADER, ...pointers.map(pointerLine));
  }
  return lines.join('\n');
}

/** Compiles the project root index within the token cap, demoting overflow to bare pointers. */
export function compileRootIndex(entries: readonly RootIndexEntry[]): RootIndex {
  const sorted = [...entries].sort((a, b) =>
    a.priority !== b.priority
      ? b.priority - a.priority
      : a.path < b.path
        ? -1
        : a.path > b.path
          ? 1
          : 0,
  );
  for (let keep = sorted.length; keep >= 0; keep -= 1) {
    const markdown = renderIndex(sorted.slice(0, keep), sorted.slice(keep));
    const tokens = estimateTokens(markdown);
    if (tokens <= ROOT_INDEX_TOKEN_CAP) {
      return { markdown, tokens, truncated: [] };
    }
  }
  let kept = sorted.length;
  while (kept > 0) {
    kept -= 1;
    const markdown = renderIndex([], sorted.slice(0, kept));
    if (estimateTokens(markdown) <= ROOT_INDEX_TOKEN_CAP) {
      return {
        markdown,
        tokens: estimateTokens(markdown),
        truncated: sorted.slice(kept).map((entry) => entry.path),
      };
    }
  }
  const markdown = INDEX_HEADER;
  return { markdown, tokens: estimateTokens(markdown), truncated: sorted.map((e) => e.path) };
}

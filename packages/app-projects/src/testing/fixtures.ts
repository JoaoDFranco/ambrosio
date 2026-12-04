// SPDX-License-Identifier: Apache-2.0
// Project fixtures for service tests.

import type { ParaProject, ProjectTemplate } from '@ambrosio/domain-projects';

import type { InMemoryProjectRepository } from './project-fakes';

/** Inserts a project directly into the in-memory repository. */
export async function seedProject(
  repository: InMemoryProjectRepository,
  slug: string,
  template: ProjectTemplate = 'feature',
): Promise<ParaProject> {
  const project: ParaProject = {
    id: `prj_${repository.projects.size + 1}`,
    slug,
    title: slug,
    paraKind: 'project',
    template,
    ticketProvider: template === 'feature' ? 'github' : 'none',
    teamRoutingMode: 'personal_only',
    archivedAt: null,
    focus: false,
  };
  await repository.insert({ __brand: 'Tx' }, project, {
    stages: [],
    integrations: {},
    featureTag: null,
  });
  return project;
}

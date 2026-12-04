// SPDX-License-Identifier: Apache-2.0
// Read-only resume view. Its dependencies are database ports only, so no model, harness or
// network call is reachable from this path.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { renderResumeView, type ResumeView } from '@ambrosio/domain-projects';

import type { ProjectChangelogRepository } from './ports/hub';
import type { HandoffPacketRepository, ProjectRepository } from './ports/projects';

export type ProjectResumeDeps = {
  readonly uow: AppDeps['uow'];
  readonly projects: ProjectRepository;
  readonly packets: HandoffPacketRepository;
  readonly changelog: ProjectChangelogRepository;
};

export class ProjectResumeReader {
  private readonly deps: ProjectResumeDeps;

  constructor(deps: ProjectResumeDeps) {
    this.deps = deps;
  }

  async resume(_ctx: UseCaseContext, slug: string): Promise<Result<ResumeView, AppError>> {
    const { uow, projects, packets, changelog } = this.deps;
    return uow.read(async (tx) => {
      const project = await projects.getBySlug(tx, slug);
      if (!project.ok) return project;
      if (project.value === null) {
        return err(appError('not_found', 'project not found', { slug }));
      }
      const packet = await packets.get(tx, project.value.id);
      if (!packet.ok) return packet;
      if (packet.value === null) {
        return err(appError('not_found', 'no handoff packet saved for this project', { slug }));
      }
      const changes = await changelog.listSince(tx, project.value.id, packet.value.parkedAt);
      if (!changes.ok) return changes;
      return ok(renderResumeView(packet.value, changes.value));
    });
  }
}

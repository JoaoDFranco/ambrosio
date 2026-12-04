// SPDX-License-Identifier: Apache-2.0
// Study planner application service: topic levels, evidence, recommendations and transitions.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import {
  literatureNoteIntent,
  recommendStudyItems,
  recordTopicEvidence,
  setTopicLevel,
  transitionStudyItem,
  type LearningTopic,
  type ReviewSignal,
  type StudyItem,
  type StudyItemStatus,
  type TopicActor,
  type TopicLevel,
} from '@ambrosio/domain-learning';

import type { LearningPorts } from './ports/learning';

export type { LearningPorts } from './ports/learning';

const HUMAN_ACTOR_PREFIXES = ['human:', 'user:'] as const;

/**
 * Positive identification of a human actor: the literal `human`, or a `human:` / `user:` prefix
 * followed by a non-empty identifier. Every other actor (system, jobs, runs, agents) is not human.
 */
export function isHumanActorId(actor: string): boolean {
  if (actor === 'human') {
    return true;
  }
  for (const prefix of HUMAN_ACTOR_PREFIXES) {
    if (actor.startsWith(prefix) && actor.slice(prefix.length).trim().length > 0) {
      return true;
    }
  }
  return false;
}

function topicActorFromContext(ctx: UseCaseContext): TopicActor {
  return isHumanActorId(ctx.actor) ? { kind: 'human' } : { kind: 'agent' };
}

export class StudyService {
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: LearningPorts;

  constructor(deps: AppDeps, ports: LearningPorts) {
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.ports = ports;
  }

  async setTopicLevel(
    ctx: UseCaseContext,
    topicId: string,
    level: TopicLevel,
  ): Promise<Result<LearningTopic, AppError>> {
    return this.uow.run(async (tx) => {
      const loaded = await this.ports.repo.getTopic(tx, ctx.workspaceId, topicId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'topic not found'));
      }
      const updated = setTopicLevel(loaded.value, level, topicActorFromContext(ctx));
      if (!updated.ok) {
        return updated;
      }
      await this.ports.repo.saveTopic(tx, updated.value);
      return ok(updated.value);
    });
  }

  async recordEvidence(
    ctx: UseCaseContext,
    signals: readonly ReviewSignal[],
  ): Promise<Result<readonly LearningTopic[], AppError>> {
    return this.uow.run(async (tx) => {
      const topics = await this.ports.repo.listTopics(tx, ctx.workspaceId);
      if (!topics.ok) {
        return topics;
      }
      const byId = new Map(topics.value.map((topic) => [topic.id, topic]));
      const touched = new Set<string>();
      for (const signal of signals) {
        touched.add(signal.topicId);
      }
      const updatedTopics: LearningTopic[] = [];
      for (const topicId of [...touched].sort((left, right) => left.localeCompare(right))) {
        const topic = byId.get(topicId);
        if (topic === undefined) {
          continue;
        }
        const updated = recordTopicEvidence(topic, signals);
        await this.ports.repo.saveTopic(tx, updated);
        updatedTopics.push(updated);
      }
      return ok(updatedTopics);
    });
  }

  async recommend(ctx: UseCaseContext): Promise<Result<readonly StudyItem[], AppError>> {
    return this.uow.run(async (tx) => {
      const topics = await this.ports.repo.listTopics(tx, ctx.workspaceId);
      if (!topics.ok) {
        return topics;
      }
      const signals = await this.ports.sources.loadReviewSignals(tx, ctx);
      if (!signals.ok) {
        return signals;
      }
      const candidates = await this.ports.sources.loadStudyCandidates(tx, ctx);
      if (!candidates.ok) {
        return candidates;
      }
      const recommended = recommendStudyItems(topics.value, signals.value, candidates.value, {
        internalSearchConfigured: this.ports.sources.isInternalSearchConfigured(),
        newId: this.ids,
      });
      if (!recommended.ok) {
        return recommended;
      }
      const existing = await this.ports.repo.listStudyItems(tx, ctx.workspaceId);
      if (!existing.ok) {
        return existing;
      }
      const known = new Set(existing.value.map((item) => `${item.topicId}\0${item.ref}`));
      const created: StudyItem[] = [];
      for (const item of recommended.value) {
        const key = `${item.topicId}\0${item.ref}`;
        if (known.has(key)) {
          continue;
        }
        known.add(key);
        await this.ports.repo.saveStudyItem(tx, item);
        created.push(item);
      }
      return ok(created);
    });
  }

  async transitionItem(
    ctx: UseCaseContext,
    itemId: string,
    to: StudyItemStatus,
  ): Promise<Result<StudyItem, AppError>> {
    return this.uow.run(async (tx) => {
      const loaded = await this.ports.repo.getStudyItem(tx, ctx.workspaceId, itemId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'study item not found'));
      }
      const transitioned = transitionStudyItem(loaded.value, to);
      if (!transitioned.ok) {
        return transitioned;
      }
      if (to === 'done') {
        const intent = literatureNoteIntent(transitioned.value);
        if (!intent.ok) {
          return intent;
        }
        const submitted = await this.ports.proposals.submit(tx, ctx, {
          intent: intent.value,
          origin: 'machine',
        });
        if (!submitted.ok) {
          return submitted;
        }
      }
      await this.ports.repo.saveStudyItem(tx, transitioned.value);
      return ok(transitioned.value);
    });
  }

  async listItems(ctx: UseCaseContext): Promise<Result<readonly StudyItem[], AppError>> {
    return this.uow.read((tx) => this.ports.repo.listStudyItems(tx, ctx.workspaceId));
  }

  async listTopics(ctx: UseCaseContext): Promise<Result<readonly LearningTopic[], AppError>> {
    return this.uow.read((tx) => this.ports.repo.listTopics(tx, ctx.workspaceId));
  }
}

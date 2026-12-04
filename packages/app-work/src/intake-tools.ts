// SPDX-License-Identifier: Apache-2.0
// Per-project allowlist of read-only MCP tools that intake research may call.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, toIso, type Result } from '@ambrosio/kernel';
import { validate } from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';

import type { IntakePorts, IntakeToolRow } from './ports/intake';

export const IntakeToolDiscoverySchema = Type.Array(
  Type.Object(
    {
      server: Type.String({ minLength: 1 }),
      tool: Type.String({ minLength: 1 }),
      capability: Type.Union([
        Type.Literal('read'),
        Type.Literal('write'),
        Type.Literal('unknown'),
      ]),
      description: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
);
export type IntakeToolDiscovery = Static<typeof IntakeToolDiscoverySchema>;

export class IntakeToolService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: Pick<IntakePorts, 'tools' | 'discovery' | 'lockfile'>;

  constructor(deps: AppDeps, ports: Pick<IntakePorts, 'tools' | 'discovery' | 'lockfile'>) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.ports = ports;
  }

  async list(ctx: UseCaseContext, projectId: string): Promise<Result<readonly IntakeToolRow[]>> {
    void ctx;
    return this.uow.read((tx) => this.ports.tools.list(tx, projectId));
  }

  async discover(ctx: UseCaseContext, projectId: string): Promise<Result<{ suggested: number }>> {
    void ctx;
    const raw = await this.ports.discovery.listTools(projectId);
    if (!raw.ok) {
      return raw;
    }
    const parsed = validate(IntakeToolDiscoverySchema, raw.value);
    if (!parsed.ok) {
      // An unreadable tool listing is never guessed at: nothing is suggested.
      return err(
        appError('unsupported', 'tool discovery output could not be parsed', {
          issues: parsed.error.details,
        }),
      );
    }
    const locked = await this.ports.lockfile.lockedTools(projectId);
    if (!locked.ok) {
      return locked;
    }
    const lockedKeys = new Set(locked.value.map((entry) => `${entry.server}\u0000${entry.tool}`));
    return this.uow.run(async (tx) => {
      const known = await this.ports.tools.list(tx, projectId);
      if (!known.ok) {
        return known;
      }
      const knownKeys = new Set(known.value.map((row) => `${row.server}\u0000${row.tool}`));
      const seenAt = toIso(this.clock.now());
      let suggested = 0;
      for (const entry of parsed.value) {
        const key = `${entry.server}\u0000${entry.tool}`;
        if (!lockedKeys.has(key) || knownKeys.has(key)) {
          continue;
        }
        knownKeys.add(key);
        const saved = await this.ports.tools.upsertSuggested(tx, {
          id: this.ids.next(),
          projectId,
          server: entry.server,
          tool: entry.tool,
          capability: entry.capability,
          status: 'suggested',
          description: entry.description ?? null,
          lastSeenAt: seenAt,
        });
        if (!saved.ok) {
          return saved;
        }
        suggested += 1;
      }
      return ok({ suggested });
    });
  }

  async decide(
    ctx: UseCaseContext,
    id: string,
    input: { status: 'approved' | 'denied' },
  ): Promise<Result<void>> {
    void ctx;
    return this.uow.run(async (tx) => {
      const row = await this.ports.tools.get(tx, id);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'intake tool not found'));
      }
      if (input.status === 'approved' && row.value.capability !== 'read') {
        return err(appError('forbidden', 'only a tool with read capability can be approved'));
      }
      return this.ports.tools.decide(tx, id, input.status, toIso(this.clock.now()));
    });
  }
}

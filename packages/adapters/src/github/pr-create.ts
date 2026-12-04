// SPDX-License-Identifier: Apache-2.0
// Pull request creation after approval. The request is bound to the approved payload hash and an
// existing pull request on the same head branch is returned instead of creating a duplicate.

import { Type } from '@sinclair/typebox';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';

import { GH_BRANCH_PATTERN, GH_REPO_PATTERN, parseJsonWith, type GhCli } from './gh.js';

export type PrCreateSpec = {
  readonly repo: string;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
};

export type CreatedPr = {
  readonly number: number;
  readonly url: string;
  readonly created: boolean;
};

export type PrCreatorOptions = {
  /** Reads the `github.prCreation.enabled` toggle; creation is refused while it is off. */
  readonly isEnabled: () => Promise<boolean>;
};

const ExistingSchema = Type.Array(
  Type.Object({ number: Type.Integer({ minimum: 1 }), url: Type.String() }),
);

function creationCommand(spec: PrCreateSpec): string {
  return `gh pr create --repo ${spec.repo} --head ${spec.head} --base ${spec.base} --title <title> --body-file -${spec.draft ? ' --draft' : ''}`;
}

export class GhPrCreator {
  private readonly gh: GhCli;
  private readonly options: PrCreatorOptions;

  constructor(gh: GhCli, options: PrCreatorOptions) {
    this.gh = gh;
    this.options = options;
  }

  async create(spec: PrCreateSpec, receipt: ApprovalReceipt): Promise<Result<CreatedPr>> {
    if (!GH_REPO_PATTERN.test(spec.repo)) {
      return err(appError('validation_failed', 'Repository must look like owner/name'));
    }
    for (const branch of [spec.head, spec.base]) {
      if (!GH_BRANCH_PATTERN.test(branch) || branch.includes('..')) {
        return err(appError('validation_failed', 'Branch name is invalid'));
      }
    }
    if (spec.title.trim() === '' || spec.title.includes('\0')) {
      return err(appError('validation_failed', 'Title must not be empty'));
    }
    if (hashPayload(spec) !== receipt.payloadHash) {
      return err(appError('approval_invalid', 'Pull request does not match the approved hash'));
    }
    if (!(await this.options.isEnabled())) {
      return err(
        appError('toggle_off', 'Pull request creation is turned off for this workspace', {
          command: creationCommand(spec),
        }),
      );
    }

    const existing = await this.findExisting(spec);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      return ok({ ...existing.value, created: false });
    }

    const args = [
      'pr',
      'create',
      '--repo',
      spec.repo,
      '--head',
      spec.head,
      '--base',
      spec.base,
      '--title',
      spec.title,
      '--body-file',
      '-',
      ...(spec.draft ? ['--draft'] : []),
    ];
    const out = await this.gh.exec(args, { stdin: spec.body });
    if (!out.ok) {
      if (out.error.code === 'timeout' || out.error.code === 'external_failed') {
        const after = await this.findExisting(spec);
        if (after.ok && after.value !== null) {
          return ok({ ...after.value, created: true });
        }
        if (out.error.code === 'timeout') {
          return err(
            appError('unknown_outcome', 'Could not confirm whether the pull request exists'),
          );
        }
      }
      return out;
    }
    const url = out.value.stdout.trim().split(/\s+/).pop() ?? '';
    const match = /\/pull\/([1-9][0-9]*)$/.exec(url);
    if (match === null) {
      return err(appError('schema_mismatch', 'gh pr create did not print a pull request URL'));
    }
    return ok({ number: Number.parseInt(match[1] ?? '', 10), url, created: true });
  }

  private async findExisting(
    spec: PrCreateSpec,
  ): Promise<Result<{ readonly number: number; readonly url: string } | null>> {
    const out = await this.gh.exec([
      'pr',
      'list',
      '--repo',
      spec.repo,
      '--head',
      spec.head,
      '--base',
      spec.base,
      '--state',
      'open',
      '--limit',
      '1',
      '--json',
      'number,url',
    ]);
    if (!out.ok) {
      return out;
    }
    const parsed = parseJsonWith(ExistingSchema, out.value.stdout, 'gh pr list output');
    if (!parsed.ok) {
      return parsed;
    }
    const first = parsed.value[0];
    return ok(first === undefined ? null : { number: first.number, url: first.url });
  }
}

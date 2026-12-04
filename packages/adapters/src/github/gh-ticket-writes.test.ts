// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { UPDATE_PROJECT_ITEM_STATUS_MUTATION, validateGhArgs } from './gh.js';

const REPO = 'repos/example-org/example-repo';

function write(method: string, endpoint: string): readonly string[] {
  return ['api', '--method', method, '--input', '-', endpoint];
}

function mutationArgs(document: string, variables: readonly string[]): readonly string[] {
  return ['api', 'graphql', '-f', `query=${document}`, ...variables.flatMap((v) => ['-f', v])];
}

const VARIABLES = ['projectId=PVT_1', 'itemId=PVTI_1', 'fieldId=PVTSSF_1', 'optionId=opt-1'];

describe('gh ticket write allowlist', () => {
  it.each([
    ['POST', `${REPO}/issues`, 'ticket.issue.create'],
    ['PATCH', `${REPO}/issues/12`, 'ticket.issue.update'],
    ['PATCH', `${REPO}/issues/12`, 'ticket.issue.transition'],
    ['POST', `${REPO}/issues/12/comments`, 'ticket.comment.create'],
  ] as const)('allows %s %s under %s', (method, endpoint, action) => {
    const checked = validateGhArgs(write(method, endpoint), { stdin: '{}', action });
    expect(checked.ok).toBe(true);
  });

  it.each([
    ['POST', `${REPO}/issues`, 'ticket.issue.update'],
    ['PATCH', `${REPO}/issues/12`, 'ticket.issue.create'],
    ['PATCH', `${REPO}/issues/12`, 'ticket.comment.create'],
    ['POST', `${REPO}/issues/12/comments`, 'ticket.issue.update'],
    ['PATCH', `${REPO}/issues/12`, 'github.comment.blockers'],
  ] as const)('refuses %s %s under the wrong action %s', (method, endpoint, action) => {
    const checked = validateGhArgs(write(method, endpoint), { stdin: '{}', action });
    expect(checked.ok).toBe(false);
  });

  it.each([
    ['DELETE', `${REPO}/issues/12`],
    ['DELETE', `${REPO}/issues/12/comments/9`],
    ['PUT', `${REPO}/issues/12/lock`],
    ['PATCH', `${REPO}/issues/12/comments/9`],
    ['PATCH', `${REPO}/pulls/12`],
    ['POST', `${REPO}/issues/12/sub_issues`],
  ] as const)('refuses %s %s', (method, endpoint) => {
    const checked = validateGhArgs(write(method, endpoint), {
      stdin: '{}',
      action: 'ticket.issue.update',
    });
    expect(checked.ok).toBe(false);
  });

  it('allows the issue search endpoint for reads only', () => {
    expect(
      validateGhArgs(['api', '--method', 'GET', 'search/issues', '-f', 'q=repo:example-org/example-repo']).ok,
    ).toBe(true);
    expect(validateGhArgs(write('POST', 'search/issues'), { stdin: '{}', action: 'ticket.issue.create' }).ok).toBe(false);
  });
});

describe('gh project status mutation', () => {
  it('allows the named mutation under the transition action with its four variables', () => {
    const checked = validateGhArgs(mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, VARIABLES), {
      action: 'ticket.issue.transition',
    });
    expect(checked.ok).toBe(true);
  });

  it('allows the named mutation when whitespace differs', () => {
    const squashed = UPDATE_PROJECT_ITEM_STATUS_MUTATION.replace(/\s+/g, ' ');
    expect(
      validateGhArgs(mutationArgs(squashed, VARIABLES), { action: 'ticket.issue.transition' }).ok,
    ).toBe(true);
  });

  it('refuses the named mutation without the transition action', () => {
    expect(validateGhArgs(mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, VARIABLES)).ok).toBe(false);
    expect(
      validateGhArgs(mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, VARIABLES), {
        action: 'ticket.issue.update',
      }).ok,
    ).toBe(false);
  });

  it('refuses extra or missing variables', () => {
    const options = { action: 'ticket.issue.transition' } as const;
    expect(
      validateGhArgs(
        mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, [...VARIABLES, 'extra=1']),
        options,
      ).ok,
    ).toBe(false);
    expect(
      validateGhArgs(mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, VARIABLES.slice(1)), options).ok,
    ).toBe(false);
  });

  it('refuses any other mutation, including a changed copy of the allowed one', () => {
    const options = { action: 'ticket.issue.transition' } as const;
    const other = 'mutation DeleteProjectItem($itemId: ID!) { deleteProjectV2Item(input: {itemId: $itemId}) { deletedItemId } }';
    expect(validateGhArgs(mutationArgs(other, ['itemId=PVTI_1']), options).ok).toBe(false);
    const changed = UPDATE_PROJECT_ITEM_STATUS_MUTATION.replace('projectV2Item', 'clientMutationId');
    expect(validateGhArgs(mutationArgs(changed, VARIABLES), options).ok).toBe(false);
  });

  it('refuses the named mutation with an operation name field', () => {
    const checked = validateGhArgs(
      mutationArgs(UPDATE_PROJECT_ITEM_STATUS_MUTATION, [...VARIABLES, 'operationName=UPDATE_PROJECT_ITEM_STATUS']),
      { action: 'ticket.issue.transition' },
    );
    expect(checked.ok).toBe(false);
  });
});

// SPDX-License-Identifier: Apache-2.0
/**
 * Approval flow shared by every CLI command that performs an external write.
 *
 * A write needs a single-use approval bound to the exact payload hash. The flow either asks a
 * human on an interactive terminal or reuses an approval issued in the console. It never answers
 * for the human: without a terminal and without a console approval nothing is requested, and
 * nothing is ever written. The write itself is sent by the caller exactly once, with no retry.
 */

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  ApprovalResponse,
  UuidSchema,
  compileValidator,
  validate,
  type ApprovalAction,
  type ApprovalBinding,
} from '@ambrosio/schemas';

import type { CliContext } from '../context.js';
import { redactForCli } from '../output.js';

const approvalValidator = compileValidator(ApprovalResponse);

export type ApprovalRequestInput = {
  readonly action: ApprovalAction;
  /** The exact payload the write will consume the approval against. */
  readonly payload: unknown;
  /** Destination or head commit the approval is bound to; empty for actions that need none. */
  readonly binding: ApprovalBinding;
  /** An approval issued in the console; when set, no new approval is created. */
  readonly approvalId?: string | undefined;
};

export type ApprovalGrant = {
  readonly approvalId: string;
  readonly payloadHash: string;
  /** Whether a human answered the prompt here or the approval came from the console. */
  readonly source: 'prompt' | 'console';
};

/** True when a human can answer a prompt on this session. */
export function isInteractive(ctx: CliContext): boolean {
  return ctx.stdin?.isTTY === true;
}

/**
 * Fails closed before any request when no human can approve: a non-interactive session must carry
 * an approval issued in the console. A malformed approval id is refused as well.
 */
export function ensureApprovalPath(
  ctx: CliContext,
  approvalId: string | undefined,
): Result<void, AppError> {
  if (approvalId !== undefined) {
    const checked = validate(UuidSchema, approvalId);
    if (!checked.ok) {
      return err(appError('validation_failed', '--approval must be an approval id'));
    }
    return ok(undefined);
  }
  if (!isInteractive(ctx)) {
    return err(
      appError('approval_required', 'This write needs a human approval and none is available', {
        hint: 'Run the command in a terminal to approve it there, or pass --approval <id> with an approval issued in the console',
      }),
    );
  }
  return ok(undefined);
}

function bindingsMatch(issued: ApprovalBinding, wanted: ApprovalBinding): boolean {
  return issued.destination === wanted.destination && issued.headSha === wanted.headSha;
}

function describeBinding(binding: ApprovalBinding): string {
  const parts: string[] = [];
  if (binding.destination !== undefined) {
    parts.push(`destination ${binding.destination}`);
  }
  if (binding.headSha !== undefined) {
    parts.push(`head ${binding.headSha}`);
  }
  return parts.length === 0 ? 'none' : parts.join(', ');
}

function isYes(answer: string): boolean {
  const normalised = answer.trim().toLowerCase();
  return normalised === 'y' || normalised === 'yes';
}

/** Reads one line from the terminal; the default answer is no, and a closed input is a no. */
function askApproval(ctx: CliContext): Promise<boolean> {
  if (ctx.stdin === undefined) {
    return Promise.resolve(false);
  }
  const input: NodeJS.ReadStream = ctx.stdin;
  return new Promise((resolve) => {
    ctx.output.writeErr('Approve? [y/N] ');
    let buffer = '';
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        cleanup();
        resolve(isYes(buffer.slice(0, newline)));
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolve(false);
    };
    function cleanup(): void {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      input.pause();
    }
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.resume();
  });
}

function printSummary(
  ctx: CliContext,
  input: ApprovalRequestInput,
  payloadHash: string,
  expiresAt: string,
): void {
  const lines = [
    '',
    `Action:       ${input.action}`,
    `Destination:  ${describeBinding(input.binding)}`,
    `Payload hash: ${payloadHash}`,
    `Expires:      ${expiresAt} (${APPROVAL_TTL_MINUTES} minutes after it was issued)`,
    'Payload:',
    redactForCli(JSON.stringify(input.payload, null, 2) ?? 'null'),
    '',
  ];
  ctx.output.writeErr(`${lines.join('\n')}\n`);
}

async function reuseConsoleApproval(
  ctx: CliContext,
  input: ApprovalRequestInput,
  approvalId: string,
  payloadHash: string,
): Promise<Result<ApprovalGrant, AppError>> {
  const client = await ctx.client();
  if (!client.ok) {
    return client;
  }
  const fetched = await client.value.request('GET', '/approvals/{id}', {
    params: { id: approvalId },
    schema: approvalValidator,
  });
  if (!fetched.ok) {
    return fetched;
  }
  const view = fetched.value;
  if (view.status === 'consumed' || view.consumedAt !== null) {
    return err(appError('approval_used', 'This approval was already used'));
  }
  if (view.status !== 'issued') {
    return err(appError('approval_invalid', `This approval is ${view.status}`));
  }
  if (Date.parse(view.expiresAt) <= ctx.now.now().getTime()) {
    return err(appError('approval_invalid', 'This approval has expired'));
  }
  if (view.action !== input.action) {
    return err(
      appError('approval_invalid', 'This approval was issued for a different action', {
        issuedFor: view.action,
      }),
    );
  }
  if (view.payloadHash !== payloadHash) {
    return err(
      appError('payload_hash_mismatch', 'This approval covers a different payload', {
        approved: view.payloadHash,
        current: payloadHash,
      }),
    );
  }
  if (!bindingsMatch(view.binding, input.binding)) {
    return err(appError('approval_invalid', 'This approval is bound to a different destination'));
  }
  return ok({ approvalId: view.id, payloadHash, source: 'console' });
}

/**
 * Obtains an approval for one write. A console approval is verified against the action, payload
 * hash, binding, expiry and use state; otherwise a new approval is requested and shown to the
 * human together with the exact payload and its hash, and only an explicit yes issues the grant.
 * The server's payload hash must equal the locally computed one, or the flow stops.
 */
export async function requestApproval(
  ctx: CliContext,
  input: ApprovalRequestInput,
): Promise<Result<ApprovalGrant, AppError>> {
  const path = ensureApprovalPath(ctx, input.approvalId);
  if (!path.ok) {
    return path;
  }
  const payloadHash = hashPayload(input.payload);
  if (input.approvalId !== undefined) {
    return reuseConsoleApproval(ctx, input, input.approvalId, payloadHash);
  }
  const client = await ctx.client();
  if (!client.ok) {
    return client;
  }
  const created = await client.value.request('POST', '/approvals', {
    body: { action: input.action, payload: input.payload, binding: input.binding },
    schema: approvalValidator,
  });
  if (!created.ok) {
    return created;
  }
  const view = created.value;
  if (view.payloadHash !== payloadHash) {
    return err(
      appError('payload_hash_mismatch', 'The server hashed the payload differently', {
        server: view.payloadHash,
        local: payloadHash,
      }),
    );
  }
  if (view.action !== input.action || !bindingsMatch(view.binding, input.binding)) {
    return err(appError('approval_invalid', 'The server issued an approval for something else'));
  }
  printSummary(ctx, input, payloadHash, view.expiresAt);
  if (!(await askApproval(ctx))) {
    return err(appError('cancelled', 'Approval declined; nothing was written'));
  }
  return ok({ approvalId: view.id, payloadHash, source: 'prompt' });
}

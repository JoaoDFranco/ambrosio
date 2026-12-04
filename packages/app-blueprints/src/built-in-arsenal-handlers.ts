// SPDX-License-Identifier: Apache-2.0
// Deterministic runtime handlers for the eight built-in arsenal packages. Every external effect
// goes through an injected port; the handlers hold no I/O, clock or randomness of their own.

import type { ApprovalGate, ApprovalReceipt, UnitOfWork } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  err,
  hashPayload,
  ok,
  SECRET_PATTERNS,
  toIso,
  type AppError,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

export const BUILT_IN_ARSENAL_KEYS = [
  'ticket-summary-pr-commenter',
  'communicator',
  'refute-debate-agent',
  'rubber-duck-coach',
  'interview-copilot',
  'agent-empathy-prompt-fixer',
  'roadmap-dependency-mapper',
  'skill-opportunity-finder',
] as const;
export type BuiltInArsenalKey = (typeof BUILT_IN_ARSENAL_KEYS)[number];

export const DEBATE_MAX_WORDS = 90;
export const DEBATE_MAX_ROUNDS = 3;
export const PROMPT_FIXER_SECTIONS = [
  'Problem',
  'Target Files',
  'Hard Constraints',
  'Requested Edits',
  'Deterministic Checks',
  'Minimal Examples',
] as const;
export type PromptFixerSection = (typeof PROMPT_FIXER_SECTIONS)[number];
export const INTERVIEW_SCORECARD_SECTIONS = [
  'Pros',
  'Cons',
  'Detailed notes',
  'Overall',
  'Questions',
  'Feedback',
] as const;
export type InterviewScorecardSection = (typeof INTERVIEW_SCORECARD_SECTIONS)[number];
export const SKILL_FINDER_MIN_OCCURRENCES = 3;

/** Write proof the ticket provider needs; structurally the provider's own write context. */
export type ArsenalTicketWrite = {
  readonly receipt: ApprovalReceipt;
  readonly idempotencyKey: string;
  readonly operationId: string;
};

export type ArsenalPostedComment = {
  readonly externalId: string;
  readonly issueKey: string;
  readonly bodyMd: string;
};

/** The one ticket provider method the commenter needs. */
export interface ArsenalTicketPort {
  readonly provider: string;
  postComment(
    key: string,
    bodyMd: string,
    write: ArsenalTicketWrite,
  ): Promise<Result<ArsenalPostedComment>>;
}

export type ArsenalWriteStatus = 'in_flight' | 'succeeded' | 'failed';

/** What the journal keeps for one idempotency key; the receipt lets a retry skip a second consume. */
export type ArsenalWriteRecord = {
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly status: ArsenalWriteStatus;
  readonly receipt: ApprovalReceipt;
  readonly operationId: string;
  readonly output: TicketSummaryOutput | undefined;
  readonly failure: string | undefined;
};

export type ArsenalWriteStart = {
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly receipt: ApprovalReceipt;
  readonly operationId: string;
};

/** Durable record of external writes, keyed by idempotency key and bound to the payload hash. */
export interface ArsenalWriteJournalPort {
  get(idempotencyKey: string): Promise<Result<ArsenalWriteRecord | undefined>>;
  recordInFlight(start: ArsenalWriteStart): Promise<Result<void>>;
  markSucceeded(idempotencyKey: string, output: TicketSummaryOutput): Promise<Result<void>>;
  markFailed(idempotencyKey: string, reason: string): Promise<Result<void>>;
}

/** Optional lookup that finds a comment the provider may already hold for a key. */
export interface ArsenalTicketRecoveryPort {
  lookupComment(idempotencyKey: string): Promise<Result<ArsenalPostedComment | undefined>>;
}

/** Whether the current runtime is local; interview material never reaches any other runtime. */
export interface ArsenalLocalityPort {
  isLocalRuntime(): boolean;
}

export type OutboxChannel = 'slack' | 'email' | 'ticket_comment';

export type OutboxDraft = {
  readonly id: string;
  readonly recipient: string;
  readonly channel: OutboxChannel;
  readonly intent: string;
  readonly bodyMd: string;
  readonly createdAt: Iso8601;
};

/** The outbox accepts drafts only; approval and sending happen there, never in a handler. */
export interface ArsenalOutboxPort {
  saveDraft(draft: OutboxDraft): Promise<Result<void>>;
}

export type SidecarEntry = {
  readonly sessionId: string;
  readonly section: InterviewScorecardSection;
  readonly text: string;
  readonly recordedAt: Iso8601;
};

/** Encrypted per-package store; raw interview material never leaves it. */
export interface ArsenalSidecarPort {
  append(entry: SidecarEntry): Promise<Result<void>>;
  list(sessionId: string): Promise<Result<readonly SidecarEntry[]>>;
}

export type ArsenalLintInput = {
  readonly text: string;
  readonly outputKind: 'debate_turn';
};
export type ArsenalLintResult = {
  readonly passed: boolean;
  readonly violations: readonly { readonly kind: string }[];
  readonly wordCount: number;
};
export type ArsenalLintFn = (input: ArsenalLintInput) => ArsenalLintResult;

export type BuiltInArsenalDeps = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly uow: UnitOfWork;
  readonly approvals: ApprovalGate;
  readonly tickets: ArsenalTicketPort;
  readonly outbox: ArsenalOutboxPort;
  readonly sidecar: ArsenalSidecarPort;
  readonly ste100Lint: ArsenalLintFn;
  readonly journal: ArsenalWriteJournalPort;
  readonly locality: ArsenalLocalityPort;
  readonly ticketRecovery?: ArsenalTicketRecoveryPort;
};

export type VerificationStatus = 'passed' | 'failed' | 'not_run';

export type TicketSummaryInput = {
  readonly ticketKey: string;
  readonly items: readonly {
    readonly title: string;
    readonly prUrl: string;
    readonly verification: VerificationStatus;
  }[];
  readonly approvalId: string | undefined;
  readonly idempotencyKey: string;
};
export type TicketSummaryOutput = {
  readonly bodyMd: string;
  readonly payloadHash: string;
  readonly comment: ArsenalPostedComment;
  readonly replayed: boolean;
};

export type CommunicatorInput = {
  readonly recipient: string;
  readonly channel: OutboxChannel;
  readonly intent: string;
  readonly points: readonly string[];
};
export type CommunicatorOutput = { readonly draft: OutboxDraft; readonly sent: false };

export type DebateFlavour = { readonly tone?: string; readonly [field: string]: unknown };
export type DebateTurnInput = {
  readonly round: number;
  readonly side: 'proponent' | 'refuter';
  readonly text: string;
  readonly flavour?: DebateFlavour;
};
export type DebateTurnOutput = {
  readonly round: number;
  readonly side: 'proponent' | 'refuter';
  readonly wordCount: number;
  readonly citations: number;
  readonly finalRound: boolean;
};

export type RubberDuckInput = { readonly turn: number; readonly text: string };
export type RubberDuckOutput = { readonly turn: number; readonly questions: number };

export type InterviewInput =
  | {
      readonly action: 'record_note';
      readonly sessionId: string;
      readonly section: InterviewScorecardSection;
      readonly text: string;
    }
  | {
      readonly action: 'propose_lessons';
      readonly sessionId: string;
      readonly lessons: readonly { readonly text: string; readonly deIdentified: boolean }[];
      readonly identifiers: readonly string[];
    }
  | {
      readonly action: 'check_brain_egress';
      readonly sessionId: string;
      readonly outbound: readonly string[];
    };
export type LessonProposal = {
  readonly id: string;
  readonly text: string;
  readonly ingest: 'lessons_only';
  readonly status: 'proposed';
};
export type InterviewOutput =
  | { readonly action: 'record_note'; readonly storedEntries: number }
  | { readonly action: 'propose_lessons'; readonly proposals: readonly LessonProposal[] }
  | { readonly action: 'check_brain_egress'; readonly clean: true };

export type PromptFixerInput = { readonly prompt: string };
export type PromptFixerOutput = {
  readonly markdown: string;
  readonly sections: Readonly<Record<PromptFixerSection, readonly string[]>>;
};

export type RoadmapInput = {
  readonly issues: readonly {
    readonly key: string;
    readonly title: string;
    readonly dependsOn: readonly string[];
  }[];
  readonly stackEdges: readonly { readonly dependent: string; readonly dependsOn: string }[];
};
export type RoadmapEdge = { readonly dependent: string; readonly dependsOn: string };
export type RoadmapOutput = {
  readonly order: readonly string[];
  readonly edges: readonly RoadmapEdge[];
  readonly cycles: readonly (readonly string[])[];
  readonly html: string;
  readonly edgeListJson: string;
};

export type SkillObservation = { readonly workflowId: string; readonly steps: readonly string[] };
export type SkillFinderInput = {
  readonly observations: readonly SkillObservation[];
  readonly minOccurrences?: number;
};
export type SkillProposal = {
  readonly id: string;
  readonly title: string;
  readonly steps: readonly string[];
  readonly occurrences: number;
  readonly status: 'proposed';
};
export type SkillFinderOutput = { readonly proposals: readonly SkillProposal[] };

export type ArsenalRequest =
  | { readonly key: 'ticket-summary-pr-commenter'; readonly input: TicketSummaryInput }
  | { readonly key: 'communicator'; readonly input: CommunicatorInput }
  | { readonly key: 'refute-debate-agent'; readonly input: DebateTurnInput }
  | { readonly key: 'rubber-duck-coach'; readonly input: RubberDuckInput }
  | { readonly key: 'interview-copilot'; readonly input: InterviewInput }
  | { readonly key: 'agent-empathy-prompt-fixer'; readonly input: PromptFixerInput }
  | { readonly key: 'roadmap-dependency-mapper'; readonly input: RoadmapInput }
  | { readonly key: 'skill-opportunity-finder'; readonly input: SkillFinderInput };

export type ArsenalResponse =
  | { readonly key: 'ticket-summary-pr-commenter'; readonly output: TicketSummaryOutput }
  | { readonly key: 'communicator'; readonly output: CommunicatorOutput }
  | { readonly key: 'refute-debate-agent'; readonly output: DebateTurnOutput }
  | { readonly key: 'rubber-duck-coach'; readonly output: RubberDuckOutput }
  | { readonly key: 'interview-copilot'; readonly output: InterviewOutput }
  | { readonly key: 'agent-empathy-prompt-fixer'; readonly output: PromptFixerOutput }
  | { readonly key: 'roadmap-dependency-mapper'; readonly output: RoadmapOutput }
  | { readonly key: 'skill-opportunity-finder'; readonly output: SkillFinderOutput };

export interface BuiltInArsenalHandlers {
  ticketSummaryPrCommenter(input: TicketSummaryInput): Promise<Result<TicketSummaryOutput>>;
  communicator(input: CommunicatorInput): Promise<Result<CommunicatorOutput>>;
  refuteDebateAgent(input: DebateTurnInput): Result<DebateTurnOutput>;
  rubberDuckCoach(input: RubberDuckInput): Result<RubberDuckOutput>;
  interviewCopilot(input: InterviewInput): Promise<Result<InterviewOutput>>;
  agentEmpathyPromptFixer(input: PromptFixerInput): Result<PromptFixerOutput>;
  roadmapDependencyMapper(input: RoadmapInput): Result<RoadmapOutput>;
  skillOpportunityFinder(input: SkillFinderInput): Result<SkillFinderOutput>;
  dispatch(request: ArsenalRequest): Promise<Result<ArsenalResponse>>;
}

const CITATION_MARKERS: readonly RegExp[] = [
  /\[REF_\d+\]/,
  /\[cite:[A-Za-z0-9][A-Za-z0-9._/-]*(?:@r[1-9][0-9]*)?\]/,
  /(?<![\w@])[a-z0-9][a-z0-9._-]*@r[1-9][0-9]*(?![\w@])/,
  /(?<![\w/.-])[\w./-]+\.[A-Za-z][A-Za-z0-9]{0,7}:[1-9][0-9]*(?![\w])/,
];
const FENCED_CODE = /```|~~~/;
const INLINE_CODE = /`[^`\n]+`/;
const INDENTED_CODE = /(?:^|\n)(?: {4}|\t)\S/;
const MARKUP_CODE = /<\/?(?:code|pre)\b/i;

function violation(message: string, details?: Readonly<Record<string, unknown>>): AppError {
  return appError('invariant_violated', message, details);
}

function invalid(message: string, details?: Readonly<Record<string, unknown>>): AppError {
  return appError('validation_failed', message, details);
}

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) =>
    new RegExp(pattern.regex.source, pattern.regex.flags.replace('g', '')).test(text),
  );
}

function countCitations(text: string): number {
  let remaining = text;
  let total = 0;
  for (const pattern of CITATION_MARKERS) {
    const marker = new RegExp(pattern.source, `${pattern.flags}g`);
    total += [...remaining.matchAll(marker)].length;
    remaining = remaining.replace(marker, ' ');
  }
  return total;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSummaryBody(input: TicketSummaryInput): string {
  const lines = input.items.map(
    (item) => `- ${item.title.trim()} (${item.prUrl.trim()}) - verification: ${item.verification}`,
  );
  return ['Work summary', ...lines].join('\n');
}

function summaryPayload(
  provider: string,
  input: TicketSummaryInput,
  bodyMd: string,
): Readonly<Record<string, string>> {
  return { provider, ticketKey: input.ticketKey, bodyMd };
}

const PATH_TOKEN =
  /(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+|[\w-]+\.(?:ts|tsx|js|mjs|json|yaml|yml|md|sql|py)\b/g;
const CONSTRAINT_WORDS = /\b(?:must|never|do not|don't|only|always|forbidden|without)\b/i;
const CHECK_WORDS = /^(?:run|pnpm|npm|yarn|node|python3?|make|cargo|go test|pytest|vitest)\b/i;
const EDIT_WORDS =
  /^(?:add|change|update|remove|rename|replace|fix|implement|write|create|move|extract)\b/i;
const EXAMPLE_WORDS = /\b(?:example|for instance|e\.g\.)\b/i;

const SECTION_ALIASES: Readonly<Record<string, PromptFixerSection>> = {
  problem: 'Problem',
  goal: 'Problem',
  context: 'Problem',
  'target files': 'Target Files',
  files: 'Target Files',
  'hard constraints': 'Hard Constraints',
  constraints: 'Hard Constraints',
  rules: 'Hard Constraints',
  'requested edits': 'Requested Edits',
  edits: 'Requested Edits',
  tasks: 'Requested Edits',
  'deterministic checks': 'Deterministic Checks',
  checks: 'Deterministic Checks',
  verification: 'Deterministic Checks',
  'minimal examples': 'Minimal Examples',
  examples: 'Minimal Examples',
};

function stripBullet(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim();
}

function organisePrompt(prompt: string): Record<PromptFixerSection, string[]> {
  const sections: Record<PromptFixerSection, string[]> = {
    Problem: [],
    'Target Files': [],
    'Hard Constraints': [],
    'Requested Edits': [],
    'Deterministic Checks': [],
    'Minimal Examples': [],
  };
  let current: PromptFixerSection | null = null;
  for (const rawLine of prompt.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }
    const heading = /^#{1,6}\s+(.+?)\s*:?\s*$/.exec(line);
    if (heading !== null) {
      const alias = SECTION_ALIASES[(heading[1] ?? '').toLowerCase()];
      current = alias ?? null;
      continue;
    }
    const text = stripBullet(line);
    if (current !== null) {
      sections[current].push(text);
      continue;
    }
    const paths = text.match(PATH_TOKEN);
    if (paths !== null) {
      for (const found of paths) {
        if (!sections['Target Files'].includes(found)) {
          sections['Target Files'].push(found);
        }
      }
    }
    if (CHECK_WORDS.test(text)) {
      sections['Deterministic Checks'].push(text);
    } else if (CONSTRAINT_WORDS.test(text)) {
      sections['Hard Constraints'].push(text);
    } else if (EXAMPLE_WORDS.test(text)) {
      sections['Minimal Examples'].push(text);
    } else if (EDIT_WORDS.test(text)) {
      sections['Requested Edits'].push(text);
    } else if (sections.Problem.length === 0) {
      sections.Problem.push(text);
    } else {
      sections['Requested Edits'].push(text);
    }
  }
  return sections;
}

type Graph = ReadonlyMap<string, ReadonlySet<string>>;

function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function stronglyConnected(graph: Graph): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  type Frame = { readonly node: string; readonly next: readonly string[]; cursor: number };
  const open = (node: string): Frame => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    return { node, next: [...(graph.get(node) ?? [])].sort(compareCodeUnits), cursor: 0 };
  };
  for (const root of [...graph.keys()].sort(compareCodeUnits)) {
    if (index.has(root)) {
      continue;
    }
    const frames: Frame[] = [open(root)];
    for (
      let frame = frames[frames.length - 1];
      frame !== undefined;
      frame = frames[frames.length - 1]
    ) {
      const next = frame.next[frame.cursor];
      if (next !== undefined) {
        frame.cursor += 1;
        if (!index.has(next)) {
          frames.push(open(next));
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node) ?? 0, index.get(next) ?? 0));
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent !== undefined) {
        low.set(parent.node, Math.min(low.get(parent.node) ?? 0, low.get(frame.node) ?? 0));
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        let member = stack.pop();
        while (member !== undefined) {
          onStack.delete(member);
          component.push(member);
          if (member === frame.node) {
            break;
          }
          member = stack.pop();
        }
        components.push(component.sort(compareCodeUnits));
      }
    }
  }
  return components;
}

function normaliseText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normaliseStep(step: string): string {
  return step.trim().toLowerCase().replace(/\s+/g, ' ');
}

class JournalWriteError extends Error {
  readonly failure: AppError;
  constructor(failure: AppError) {
    super(failure.message);
    this.failure = failure;
  }
}

export function createBuiltInArsenalHandlers(deps: BuiltInArsenalDeps): BuiltInArsenalHandlers {
  async function ticketSummaryPrCommenter(
    input: TicketSummaryInput,
  ): Promise<Result<TicketSummaryOutput>> {
    if (deps.tickets.provider === 'none') {
      return err(
        appError('unsupported_in_none_mode', 'the none provider cannot post a ticket comment'),
      );
    }
    if (input.ticketKey.trim() === '' || input.idempotencyKey.trim() === '') {
      return err(invalid('ticket key and idempotency key are required'));
    }
    if (input.items.length === 0) {
      return err(invalid('at least one summary item is required'));
    }
    const bodyMd = buildSummaryBody(input);
    if (containsSecret(bodyMd)) {
      return err(appError('forbidden', 'the summary contains credential-like text'));
    }
    const payload = summaryPayload(deps.tickets.provider, input, bodyMd);
    const payloadHash = hashPayload(payload);

    const existing = await deps.journal.get(input.idempotencyKey);
    if (!existing.ok) {
      return err(existing.error);
    }
    if (existing.value !== undefined) {
      const record = existing.value;
      if (record.payloadHash !== payloadHash) {
        return err(
          appError('conflict', 'the idempotency key was already used for a different payload'),
        );
      }
      if (record.status === 'succeeded' && record.output !== undefined) {
        return ok({ ...record.output, replayed: true });
      }
      return await finishWrite(
        input,
        bodyMd,
        payloadHash,
        record.receipt,
        record.operationId,
        true,
      );
    }

    const consumed = await deps.uow
      .run(async (tx): Promise<Result<ArsenalWriteStart>> => {
        const receipt = await deps.approvals.consume(tx, {
          approvalId: input.approvalId,
          action: 'ticket.comment.create',
          payload,
          binding: { destination: input.ticketKey },
        });
        if (!receipt.ok) {
          return receipt;
        }
        const start: ArsenalWriteStart = {
          idempotencyKey: input.idempotencyKey,
          payloadHash,
          receipt: receipt.value,
          operationId: deps.ids.next(),
        };
        const recorded = await deps.journal.recordInFlight(start);
        if (!recorded.ok) {
          throw new JournalWriteError(recorded.error);
        }
        return ok(start);
      })
      .catch((error: unknown): Result<ArsenalWriteStart> => {
        if (error instanceof JournalWriteError) {
          return err(error.failure);
        }
        throw error;
      });
    if (!consumed.ok) {
      return err(consumed.error);
    }
    const started = consumed.value;
    return await finishWrite(
      input,
      bodyMd,
      payloadHash,
      started.receipt,
      started.operationId,
      false,
    );
  }

  async function finishWrite(
    input: TicketSummaryInput,
    bodyMd: string,
    payloadHash: string,
    receipt: ApprovalReceipt,
    operationId: string,
    mayHaveLanded: boolean,
  ): Promise<Result<TicketSummaryOutput>> {
    let comment: ArsenalPostedComment | undefined;
    let recovered = false;
    if (mayHaveLanded && deps.ticketRecovery !== undefined) {
      const found = await deps.ticketRecovery.lookupComment(input.idempotencyKey);
      if (!found.ok) {
        return err(found.error);
      }
      comment = found.value;
      recovered = comment !== undefined;
    }
    if (comment === undefined) {
      const posted = await deps.tickets.postComment(input.ticketKey, bodyMd, {
        receipt,
        idempotencyKey: input.idempotencyKey,
        operationId,
      });
      if (!posted.ok) {
        await deps.journal.markFailed(input.idempotencyKey, posted.error.code);
        return err(posted.error);
      }
      comment = posted.value;
    }
    const output: TicketSummaryOutput = { bodyMd, payloadHash, comment, replayed: recovered };
    const marked = await deps.journal.markSucceeded(input.idempotencyKey, output);
    if (!marked.ok) {
      return err(marked.error);
    }
    return ok(output);
  }

  async function communicator(input: CommunicatorInput): Promise<Result<CommunicatorOutput>> {
    if (input.recipient.trim() === '' || input.intent.trim() === '') {
      return err(invalid('recipient and intent are required'));
    }
    if (input.points.length === 0) {
      return err(invalid('at least one point is required'));
    }
    const bodyMd = [input.intent.trim(), ...input.points.map((point) => `- ${point.trim()}`)].join(
      '\n',
    );
    if (containsSecret(bodyMd)) {
      return err(appError('forbidden', 'the draft contains credential-like text'));
    }
    const draft: OutboxDraft = {
      id: deps.ids.next(),
      recipient: input.recipient.trim(),
      channel: input.channel,
      intent: input.intent.trim(),
      bodyMd,
      createdAt: toIso(deps.clock.now()),
    };
    const saved = await deps.outbox.saveDraft(draft);
    if (!saved.ok) {
      return err(saved.error);
    }
    return ok({ draft, sent: false });
  }

  function refuteDebateAgent(input: DebateTurnInput): Result<DebateTurnOutput> {
    if (!Number.isInteger(input.round) || input.round < 1) {
      return err(invalid('round must be a positive integer'));
    }
    if (input.round > DEBATE_MAX_ROUNDS) {
      return err(violation('the debate stops after the round cap', { cap: DEBATE_MAX_ROUNDS }));
    }
    const lint = deps.ste100Lint({ text: input.text, outputKind: 'debate_turn' });
    if (lint.wordCount > DEBATE_MAX_WORDS) {
      return err(
        violation('the turn is longer than the word cap', {
          words: lint.wordCount,
          cap: DEBATE_MAX_WORDS,
        }),
      );
    }
    const blocking = lint.violations.filter((found) => found.kind !== 'passive_voice');
    if (!lint.passed && blocking.length > 0) {
      return err(
        violation('the turn breaks the terse-output rules', {
          kinds: blocking.map((found) => found.kind),
        }),
      );
    }
    const citations = countCitations(input.text);
    if (citations < 1) {
      return err(violation('every turn needs at least one citation'));
    }
    return ok({
      round: input.round,
      side: input.side,
      wordCount: lint.wordCount,
      citations,
      finalRound: input.round === DEBATE_MAX_ROUNDS,
    });
  }

  function rubberDuckCoach(input: RubberDuckInput): Result<RubberDuckOutput> {
    if (!Number.isInteger(input.turn) || input.turn < 1) {
      return err(invalid('turn must be a positive integer'));
    }
    if (input.text.trim() === '') {
      return err(invalid('a turn needs text'));
    }
    const questions = [...input.text.matchAll(/\?(?=\s|$)/g)].length;
    if (input.turn === 1) {
      if (
        FENCED_CODE.test(input.text) ||
        INLINE_CODE.test(input.text) ||
        INDENTED_CODE.test(input.text) ||
        MARKUP_CODE.test(input.text)
      ) {
        return err(violation('the first turn never contains code'));
      }
      if (questions === 0) {
        return err(violation('the first turn opens with design questions'));
      }
    }
    return ok({ turn: input.turn, questions });
  }

  async function interviewCopilot(input: InterviewInput): Promise<Result<InterviewOutput>> {
    switch (input.action) {
      case 'record_note': {
        if (!deps.locality.isLocalRuntime()) {
          return err(appError('forbidden', 'interview material stays on local runtimes'));
        }
        if (!INTERVIEW_SCORECARD_SECTIONS.includes(input.section)) {
          return err(invalid('unknown scorecard section'));
        }
        if (input.text.trim() === '') {
          return err(invalid('a note needs text'));
        }
        const stored = await deps.sidecar.append({
          sessionId: input.sessionId,
          section: input.section,
          text: input.text,
          recordedAt: toIso(deps.clock.now()),
        });
        if (!stored.ok) {
          return err(stored.error);
        }
        const entries = await deps.sidecar.list(input.sessionId);
        if (!entries.ok) {
          return err(entries.error);
        }
        return ok({ action: 'record_note', storedEntries: entries.value.length });
      }
      case 'propose_lessons': {
        if (!deps.locality.isLocalRuntime()) {
          return err(appError('forbidden', 'interview material stays on local runtimes'));
        }
        const stored = await deps.sidecar.list(input.sessionId);
        if (!stored.ok) {
          return err(stored.error);
        }
        const rawNotes = stored.value
          .map((entry) => normaliseText(entry.text))
          .filter((note) => note !== '');
        const proposals: LessonProposal[] = [];
        for (const lesson of input.lessons) {
          const normalised = normaliseText(lesson.text);
          if (
            normalised === '' ||
            rawNotes.some((note) => note === normalised || normalised.includes(note))
          ) {
            return err(appError('forbidden', 'a lesson may not repeat raw sidecar text'));
          }
          const lowered = lesson.text.toLowerCase();
          const leaksIdentifier = input.identifiers.some(
            (identifier) => identifier.trim() !== '' && lowered.includes(identifier.toLowerCase()),
          );
          if (!lesson.deIdentified || leaksIdentifier || containsSecret(lesson.text)) {
            return err(
              appError('forbidden', 'a lesson must be de-identified before it leaves the sidecar'),
            );
          }
          proposals.push({
            id: deps.ids.next(),
            text: lesson.text.trim(),
            ingest: 'lessons_only',
            status: 'proposed',
          });
        }
        return ok({ action: 'propose_lessons', proposals });
      }
      case 'check_brain_egress': {
        const entries = await deps.sidecar.list(input.sessionId);
        if (!entries.ok) {
          return err(entries.error);
        }
        for (const entry of entries.value) {
          const raw = entry.text.trim();
          if (raw !== '' && input.outbound.some((text) => text.includes(raw))) {
            return err(
              appError('forbidden', 'raw sidecar content may not reach the brain', {
                section: entry.section,
              }),
            );
          }
        }
        return ok({ action: 'check_brain_egress', clean: true });
      }
      default:
        return assertNever(input);
    }
  }

  function agentEmpathyPromptFixer(input: PromptFixerInput): Result<PromptFixerOutput> {
    if (input.prompt.trim() === '') {
      return err(invalid('a prompt is required'));
    }
    const sections = organisePrompt(input.prompt);
    const blocks = PROMPT_FIXER_SECTIONS.map((name) => {
      const lines = sections[name];
      const body =
        lines.length === 0 ? 'None stated.' : lines.map((line) => `- ${line}`).join('\n');
      return `## ${name}\n\n${body}`;
    });
    const markdown = `${blocks.join('\n\n')}\n`;
    const headingCount = [...markdown.matchAll(/^## /gm)].length;
    if (headingCount !== PROMPT_FIXER_SECTIONS.length) {
      return err(violation('the rewrite must have exactly six sections', { found: headingCount }));
    }
    return ok({ markdown, sections });
  }

  function roadmapDependencyMapper(input: RoadmapInput): Result<RoadmapOutput> {
    const titles = new Map<string, string>();
    const declared: RoadmapEdge[] = [];
    for (const issue of input.issues) {
      if (issue.key.trim() === '') {
        return err(invalid('every issue needs a key'));
      }
      titles.set(issue.key, issue.title);
      for (const dependency of issue.dependsOn) {
        declared.push({ dependent: issue.key, dependsOn: dependency });
      }
    }
    declared.push(...input.stackEdges);
    const seen = new Set<string>();
    const edges: RoadmapEdge[] = [];
    for (const edge of declared) {
      const id = `${edge.dependent}\u0000${edge.dependsOn}`;
      if (!seen.has(id)) {
        seen.add(id);
        edges.push(edge);
      }
      for (const key of [edge.dependent, edge.dependsOn]) {
        if (!titles.has(key)) {
          titles.set(key, key);
        }
      }
    }
    const graph = new Map<string, Set<string>>();
    for (const key of titles.keys()) {
      graph.set(key, new Set());
    }
    for (const edge of edges) {
      graph.get(edge.dependent)?.add(edge.dependsOn);
    }
    const cycles = stronglyConnected(graph)
      .filter(
        (component) =>
          component.length > 1 ||
          (component[0] !== undefined && graph.get(component[0])?.has(component[0]) === true),
      )
      .sort((a, b) => compareCodeUnits(a[0] ?? '', b[0] ?? ''));
    const cyclic = new Set(cycles.flat());
    const dagEdges = edges
      .filter((edge) => !cyclic.has(edge.dependent) && !cyclic.has(edge.dependsOn))
      .sort(
        (a, b) =>
          compareCodeUnits(a.dependent, b.dependent) || compareCodeUnits(a.dependsOn, b.dependsOn),
      );
    const nodes = [...titles.keys()].filter((key) => !cyclic.has(key)).sort(compareCodeUnits);
    const remaining = new Map(nodes.map((key) => [key, new Set<string>()]));
    for (const edge of dagEdges) {
      remaining.get(edge.dependent)?.add(edge.dependsOn);
    }
    const order: string[] = [];
    const pending = new Set(nodes);
    while (pending.size > 0) {
      const ready = [...pending]
        .filter((key) => [...(remaining.get(key) ?? [])].every((dep) => !pending.has(dep)))
        .sort(compareCodeUnits);
      const next = ready[0];
      if (next === undefined) {
        return err(violation('the dependency graph still has a cycle after removal'));
      }
      order.push(next);
      pending.delete(next);
    }
    const items = order
      .map((key, position) => {
        const needs = dagEdges
          .filter((edge) => edge.dependent === key)
          .map((edge) => escapeHtml(edge.dependsOn));
        const suffix = needs.length === 0 ? '' : ` needs ${needs.join(', ')}`;
        return `<li id="node-${String(position + 1)}">${escapeHtml(key)}: ${escapeHtml(titles.get(key) ?? key)}${suffix}</li>`;
      })
      .join('');
    const cycleItems = cycles
      .map((component) => `<li>${component.map(escapeHtml).join(', ')}</li>`)
      .join('');
    const cycleBlock =
      cycles.length === 0 ? '' : `<h2>Cycles</h2><ul class="cycles">${cycleItems}</ul>`;
    const html = `<section><h1>Roadmap</h1><ol>${items}</ol>${cycleBlock}</section>`;
    return ok({
      order,
      edges: dagEdges,
      cycles,
      html,
      edgeListJson: JSON.stringify(dagEdges),
    });
  }

  function skillOpportunityFinder(input: SkillFinderInput): Result<SkillFinderOutput> {
    const threshold = input.minOccurrences ?? SKILL_FINDER_MIN_OCCURRENCES;
    if (!Number.isInteger(threshold) || threshold < 2) {
      return err(invalid('minOccurrences must be an integer of at least two'));
    }
    const groups = new Map<string, { steps: string[]; workflows: Set<string> }>();
    for (const observation of input.observations) {
      const steps = observation.steps.map(normaliseStep).filter((step) => step !== '');
      if (steps.length < 2) {
        continue;
      }
      if (steps.some(containsSecret)) {
        return err(appError('forbidden', 'a workflow step contains credential-like text'));
      }
      const signature = steps.join('\u0000');
      const group = groups.get(signature) ?? { steps, workflows: new Set<string>() };
      group.workflows.add(observation.workflowId);
      groups.set(signature, group);
    }
    const proposals: SkillProposal[] = [...groups.values()]
      .filter((group) => group.workflows.size >= threshold)
      .sort(
        (a, b) =>
          b.workflows.size - a.workflows.size || compareCodeUnits(a.steps.join(), b.steps.join()),
      )
      .map((group) => ({
        id: deps.ids.next(),
        title: `Skill for ${group.steps[0] ?? 'workflow'} then ${group.steps[group.steps.length - 1] ?? 'finish'}`,
        steps: group.steps,
        occurrences: group.workflows.size,
        status: 'proposed' as const,
      }));
    return ok({ proposals });
  }

  async function dispatch(request: ArsenalRequest): Promise<Result<ArsenalResponse>> {
    switch (request.key) {
      case 'ticket-summary-pr-commenter': {
        const result = await ticketSummaryPrCommenter(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'communicator': {
        const result = await communicator(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'refute-debate-agent': {
        const result = refuteDebateAgent(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'rubber-duck-coach': {
        const result = rubberDuckCoach(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'interview-copilot': {
        const result = await interviewCopilot(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'agent-empathy-prompt-fixer': {
        const result = agentEmpathyPromptFixer(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'roadmap-dependency-mapper': {
        const result = roadmapDependencyMapper(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      case 'skill-opportunity-finder': {
        const result = skillOpportunityFinder(request.input);
        return result.ok ? ok({ key: request.key, output: result.value }) : result;
      }
      default:
        return assertNever(request);
    }
  }

  return {
    ticketSummaryPrCommenter,
    communicator,
    refuteDebateAgent,
    rubberDuckCoach,
    interviewCopilot,
    agentEmpathyPromptFixer,
    roadmapDependencyMapper,
    skillOpportunityFinder,
    dispatch,
  };
}

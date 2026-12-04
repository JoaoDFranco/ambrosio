// SPDX-License-Identifier: Apache-2.0
/** Intake screen: depth, sources, question rounds, the cited dossier and spec confirmation. */

import { hashPayload } from '@ambrosio/kernel';
import { APPROVAL_TTL_MINUTES, type ApprovalAction, type IntakeDepth } from '@ambrosio/schemas';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { queryKeys } from '../../api/query-keys';
import {
  useCreateApproval,
  useCreateOutboxMessage,
  useSettings,
  useToggles,
} from '../../api/hooks/platform';
import {
  useAnswerIntakeQuestions,
  useChangeIntakeDepth,
  useConfirmIntake,
  useDecideIntakeTool,
  useIntake,
  useIntakeEvents,
  useIntakeTools,
  useSendIntakeQuestion,
  useWorkItem,
} from '../../api/hooks/work';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { Tooltip, TooltipProvider } from '../../components/ui/tooltip';

import { DossierView } from './dossier-view';
import { QuestionsPanel, type IntakeAnswerInput } from './questions-panel';
import { currentRound } from './questions-round';
import { SourcesPanel } from './sources-panel';

const INTAKE_REFRESH_EVENTS: readonly string[] = [
  'intake.source_read',
  'intake.question_asked',
  'intake.answered',
  'intake.confirmed',
];
const DEFAULT_MAX_ROUNDS = 2;
const DEFAULT_QUESTIONS_PER_ROUND = 7;
const DEFAULT_PROVIDER = 'local_md';
const DEPTH_ORDER: readonly IntakeDepth[] = ['baseline', 'standard', 'deep'];
const IMPORTED_MINIMUM_DEPTH: IntakeDepth = 'standard';
const LOWERING_RULE =
  'Imported work keeps at least standard depth, and other work cannot be lowered once raised.';
const RECOVERABLE_CODES: readonly string[] = ['approval_used', 'approval_invalid', 'stale'];

type PendingConfirmation =
  | {
      readonly kind: 'confirm';
      readonly action: 'intake.confirm';
      readonly payload: { readonly specHash: string; readonly dossierHash: string };
      readonly destination: string;
      readonly summary: string;
      readonly expiresAt: string;
    }
  | {
      readonly kind: 'question';
      readonly action: 'ticket.comment.create';
      readonly questionId: string;
      readonly payload: { readonly questionId: string; readonly text: string };
      readonly destination: string;
      readonly summary: string;
      readonly expiresAt: string;
    };

function depthRank(depth: IntakeDepth): number {
  return DEPTH_ORDER.indexOf(depth);
}

function expiry(): string {
  return new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString();
}

function problemTitle(error: unknown): string {
  if (isApiError(error)) {
    return error.title;
  }
  return 'The request failed. Try again in a moment.';
}

function workspacePath(slug: string | undefined, rest: string): string {
  return slug === undefined ? rest : `/ws/${slug}${rest}`;
}

export function IntakePage(): React.JSX.Element {
  const params = useParams();
  const intakeId = params['id'];
  const slug = params['slug'];

  const intakeQuery = useIntake(intakeId);
  const intake = intakeQuery.data;
  const workItemQuery = useWorkItem(intake?.workItemId);
  const toolsQuery = useIntakeTools();
  const events = useIntakeEvents(intakeId);
  const settingsQuery = useSettings();
  const togglesQuery = useToggles();
  const changeDepth = useChangeIntakeDepth();
  const confirmIntake = useConfirmIntake();
  const answerQuestions = useAnswerIntakeQuestions();
  const sendQuestion = useSendIntakeQuestion();
  const decideTool = useDecideIntakeTool();
  const createApproval = useCreateApproval();
  const createOutboxMessage = useCreateOutboxMessage();
  const queryClient = useQueryClient();

  const [depthReason, setDepthReason] = useState('');
  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [staleAtHash, setStaleAtHash] = useState<string | null>(null);
  const processedEvents = useRef<ReadonlySet<string>>(new Set());

  const dossierHash = intake?.dossierHash ?? null;
  useEffect(() => {
    const seen = processedEvents.current;
    const fresh = events.events.filter((event) => !seen.has(event.id));
    if (fresh.length === 0) {
      return;
    }
    processedEvents.current = new Set([...seen, ...fresh.map((event) => event.id)]);
    if (fresh.some((event) => event.type === 'dossier.stale')) {
      setStaleAtHash(dossierHash ?? 'none');
    }
    if (fresh.some((event) => INTAKE_REFRESH_EVENTS.includes(event.type))) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.work.intake(intakeId ?? '') });
    }
  }, [events.events, dossierHash, queryClient, intakeId]);

  const refetchIntake = intakeQuery.refetch;
  const reportFailure = useCallback(
    (error: unknown): void => {
      setActionError(problemTitle(error));
      if (isApiError(error) && RECOVERABLE_CODES.includes(error.code)) {
        void refetchIntake();
      }
    },
    [refetchIntake],
  );

  if (intakeQuery.isLoading) {
    return (
      <div className="stack" data-gap="4" data-testid="intake-page">
        <Skeleton lines={4} />
      </div>
    );
  }
  if (intake === undefined) {
    return (
      <div data-testid="intake-page">
        <EmptyState
          title="Intake not available"
          description={
            intakeQuery.isError ? problemTitle(intakeQuery.error) : 'No intake selected.'
          }
        />
      </div>
    );
  }

  const workItem = workItemQuery.data;
  const settingValues = settingsQuery.data?.values;
  const maxRoundsSetting = settingValues?.['intake.maxRounds'];
  const maxRounds = typeof maxRoundsSetting === 'number' ? maxRoundsSetting : DEFAULT_MAX_ROUNDS;
  const perRoundSetting = settingValues?.['intake.maxQuestionsPerRound'];
  const maxQuestionsPerRound =
    typeof perRoundSetting === 'number' ? perRoundSetting : DEFAULT_QUESTIONS_PER_ROUND;
  const providerSetting = settingValues?.['tickets.provider'];
  const ticketProvider = typeof providerSetting === 'string' ? providerSetting : DEFAULT_PROVIDER;
  const externalToggle = togglesQuery.data?.items.find(
    (toggle) => toggle.key === 'intake.externalQuestions',
  );
  const externalQuestionsEnabled =
    externalToggle !== undefined &&
    (externalToggle.mode === 'on' || externalToggle.mode === 'locked_on');

  const round = currentRound(intake.questions, maxQuestionsPerRound, maxRounds);
  const openBlocking = intake.questions.filter(
    (question) => question.blocking && question.status === 'open',
  ).length;
  const stale = intake.stale || staleAtHash === (dossierHash ?? 'none');
  const imported = workItem?.origin === 'imported';
  const reasonTyped = depthReason.trim().length > 0;

  const submitDepth = (depth: IntakeDepth): void => {
    setActionError(null);
    const reason = depthReason.trim();
    changeDepth.mutate(
      { id: intake.id, depth, ...(reason.length > 0 ? { reason } : {}) },
      {
        onSuccess: () => {
          setDepthReason('');
        },
        onError: reportFailure,
      },
    );
  };

  const submitAnswer = (answer: IntakeAnswerInput): void => {
    setActionError(null);
    answerQuestions.mutate({ id: intake.id, answers: [answer] }, { onError: reportFailure });
  };

  const openConfirm = (): void => {
    if (intake.dossier === null || intake.dossierHash === null) {
      return;
    }
    const dossierHashValue = intake.dossierHash;
    const specHash = hashPayload(intake.dossier.spec);
    setActionError(null);
    setPending({
      kind: 'confirm',
      action: 'intake.confirm',
      payload: { specHash, dossierHash: dossierHashValue },
      destination: '',
      summary: `Confirm the spec (${specHash}) built from dossier ${dossierHashValue}.`,
      expiresAt: expiry(),
    });
  };

  const openQuestion = (questionId: string): void => {
    const question = intake.questions.find((candidate) => candidate.id === questionId);
    if (question === undefined || workItem?.ticketKey === undefined) {
      return;
    }
    setActionError(null);
    setPending({
      kind: 'question',
      action: 'ticket.comment.create',
      questionId,
      payload: { questionId, text: question.text },
      destination: `${ticketProvider}:${workItem.ticketKey}`,
      summary: `Post this question as a comment on ${workItem.ticketKey}.`,
      expiresAt: expiry(),
    });
  };

  const draftSlackQuestion = async (questionId: string, channel: string): Promise<boolean> => {
    const question = intake.questions.find((candidate) => candidate.id === questionId);
    if (question === undefined) {
      return false;
    }
    setActionError(null);
    try {
      await createOutboxMessage.mutateAsync({
        destination: { type: 'channel', to: channel },
        text: question.text,
        source: { kind: 'intake_question', id: question.id },
      });
      return true;
    } catch (error: unknown) {
      reportFailure(error);
      return false;
    }
  };

  const runPending = async (): Promise<void> => {
    if (pending === null) {
      return;
    }
    const action: ApprovalAction = pending.action;
    try {
      const approval = await createApproval.mutateAsync({
        action,
        payload: pending.payload,
        ...(pending.destination.length > 0
          ? { binding: { destination: pending.destination } }
          : {}),
      });
      switch (pending.kind) {
        case 'confirm':
          await confirmIntake.mutateAsync({
            id: intake.id,
            specHash: pending.payload.specHash,
            dossierHash: pending.payload.dossierHash,
            approvalId: approval.id,
          });
          break;
        case 'question':
          await sendQuestion.mutateAsync({
            id: intake.id,
            questionId: pending.questionId,
            approvalId: approval.id,
          });
          break;
        default: {
          const unreachable: never = pending;
          throw new Error(`unhandled confirmation ${JSON.stringify(unreachable)}`);
        }
      }
      setPending(null);
    } catch (error: unknown) {
      setPending(null);
      reportFailure(error);
    }
  };

  const depthButtons = DEPTH_ORDER.filter((depth) => depth !== intake.depth).map((depth) => {
    const lowering = depthRank(depth) < depthRank(intake.depth);
    const loweringAllowed =
      lowering && imported && depthRank(depth) >= depthRank(IMPORTED_MINIMUM_DEPTH) && reasonTyped;
    const disabled = changeDepth.isPending || (lowering && !loweringAllowed);
    const button = (
      <Button
        size="sm"
        disabled={disabled}
        data-testid={`intake-depth-set-${depth}`}
        onClick={() => {
          submitDepth(depth);
        }}
      >
        {lowering ? `Lower to ${depth}` : `Raise to ${depth}`}
      </Button>
    );
    if (!lowering) {
      return <span key={depth}>{button}</span>;
    }
    return (
      <Tooltip key={depth} content={LOWERING_RULE}>
        <span>{button}</span>
      </Tooltip>
    );
  });

  return (
    <div className="stack work-screen" data-gap="4" data-testid="intake-page">
      <header className="stack" data-gap="2">
        <div className="cluster" data-gap="2">
          <span className="muted">{workItem?.ticketKey ?? 'local'}</span>
          <h2>{workItem?.title ?? 'Intake'}</h2>
        </div>
        <div className="cluster" data-gap="3">
          <Badge tone="accent" data-testid="intake-depth">
            {intake.depth}
          </Badge>
          <Badge>{workItem?.intakeSubstate ?? 'gathering'}</Badge>
          <span className="muted">
            Round {round} of {maxRounds}
          </span>
          {workItem !== undefined ? (
            <Link to={workspacePath(slug, '/queue')}>Back to queue</Link>
          ) : null}
        </div>
        <ul className="stack" data-gap="1" aria-label="Depth reasons">
          {intake.depthReasons.map((reason, index) => (
            <li key={`${index}:${reason}`} data-testid={`depth-reason-${index}`}>
              {reason}
            </li>
          ))}
        </ul>
        <TooltipProvider>
          <div className="cluster" data-gap="2">
            <Field label="Depth change reason">
              <Input
                value={depthReason}
                data-testid="intake-depth-reason-input"
                onChange={(event) => {
                  setDepthReason(event.target.value);
                }}
              />
            </Field>
            {depthButtons}
          </div>
        </TooltipProvider>
      </header>

      {events.status === 'error' ? (
        <p
          role="status"
          className="work-banner"
          data-tone="warning"
          data-testid="stream-reconnecting"
        >
          Live updates dropped. Reconnecting.
        </p>
      ) : null}
      {actionError !== null ? (
        <p role="alert" className="work-banner" data-tone="danger" data-testid="intake-error">
          {actionError}
        </p>
      ) : null}

      <Tabs defaultValue="sources" className="work-panes">
        <TabsList className="work-pane-tabs" aria-label="Intake panes">
          <TabsTrigger value="sources">Sources</TabsTrigger>
          <TabsTrigger value="questions">Questions</TabsTrigger>
          <TabsTrigger value="dossier">Dossier</TabsTrigger>
        </TabsList>
        <TabsContent value="sources" forceMount>
          <SourcesPanel
            sources={intake.sources}
            tools={toolsQuery.data?.items ?? []}
            decidingToolId={decideTool.isPending ? decideTool.variables?.id : undefined}
            onDecideTool={(toolId, decision) => {
              setActionError(null);
              decideTool.mutate({ id: toolId, decision }, { onError: reportFailure });
            }}
          />
        </TabsContent>
        <TabsContent value="questions" forceMount>
          <QuestionsPanel
            questions={intake.questions}
            maxRounds={maxRounds}
            maxQuestionsPerRound={maxQuestionsPerRound}
            externalQuestionsEnabled={externalQuestionsEnabled}
            ticketProvider={ticketProvider}
            submitting={answerQuestions.isPending}
            onAnswer={submitAnswer}
            onAskExternally={openQuestion}
            onAskInSlack={draftSlackQuestion}
            outboxPath={workspacePath(slug, '/outbox')}
          />
        </TabsContent>
        <TabsContent value="dossier" forceMount>
          <DossierView
            dossier={intake.dossier}
            stale={stale}
            openBlockingQuestions={openBlocking}
            confirming={confirmIntake.isPending}
            onConfirm={openConfirm}
          />
        </TabsContent>
      </Tabs>

      <ConfirmWriteDialog
        open={pending !== null}
        action={pending?.action ?? 'intake.confirm'}
        destination={pending?.destination ?? ''}
        payload={pending?.payload ?? {}}
        payloadHash={pending === null ? hashPayload({}) : hashPayload(pending.payload)}
        expiresAt={pending?.expiresAt ?? new Date().toISOString()}
        summary={pending?.summary ?? ''}
        pending={createApproval.isPending || confirmIntake.isPending || sendQuestion.isPending}
        onConfirm={() => {
          void runPending();
        }}
        onCancel={() => {
          setPending(null);
        }}
      />
    </div>
  );
}

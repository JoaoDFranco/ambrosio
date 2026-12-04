// SPDX-License-Identifier: Apache-2.0
/** Code hover card: WHAT and WHY tabs read from precomputed data, with no model call on hover. */

import { hashPayload } from '@ambrosio/kernel';
import { HOVER_QUESTION_MAX_LENGTH, type HoverExplainRequest } from '@ambrosio/schemas';
import { useState } from 'react';

import {
  useHoverExplain,
  useHoverFollowUp,
  useLockHoverPreference,
} from '../../api/hooks/validation-v2';
import { Button } from '../../components/ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '../../components/ui/popover';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { Textarea } from '../../components/ui/textarea';

export type HoverExplainerCardProps = {
  readonly request: HoverExplainRequest | undefined;
};

function cardIdFor(request: HoverExplainRequest): string {
  const { startByte, endByte } = request.astNodeRange;
  return `${request.repoSlug}:${request.filePath}@${request.blobSha}:${startByte}-${endByte}`;
}

function noop(): void {
  return undefined;
}

/**
 * Shows the explainer for one code range. The payload is read through a cached query, so hovering a
 * range that was already read never reaches the server; follow-up questions and the preference lock
 * run only from explicit clicks.
 */
export function HoverExplainerCard({ request }: HoverExplainerCardProps): React.JSX.Element | null {
  const explain = useHoverExplain(request);
  const followUp = useHoverFollowUp();
  const lock = useLockHoverPreference();
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  if (request === undefined) {
    return null;
  }
  const payload = explain.data;
  const cardId = cardIdFor(request);

  const handleLock = (): void => {
    if (payload === undefined) {
      return;
    }
    setNotice(null);
    lock.mutate(
      { cardId, baseRev: 0, payloadHash: hashPayload(payload) },
      {
        onSuccess: (response) => {
          setNotice(
            `Locked as a preference. Proposal ${response.proposalId} was created for review.`,
          );
        },
        onError: (error) => {
          setNotice(error.title);
        },
      },
    );
  };

  const handleAsk = (): void => {
    const text = question.trim();
    if (text.length === 0) {
      return;
    }
    setNotice(null);
    followUp.mutate({ cardId, question: text }, { onError: (error) => setNotice(error.title) });
  };

  return (
    <Popover open onOpenChange={noop}>
      <PopoverAnchor asChild>
        <span aria-hidden="true" />
      </PopoverAnchor>
      <PopoverContent
        testId="hover-card"
        side="bottom"
        align="start"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
      >
        <div className="stack" data-gap="2">
          {explain.isLoading ? <Skeleton lines={3} /> : null}
          {explain.isError ? <p role="alert">{explain.error.title}</p> : null}
          {payload !== undefined ? (
            <>
              <p data-testid="hover-headline">
                <strong>{payload.symbol}</strong>: {payload.what.summarySte100}
              </p>
              <Tabs defaultValue="what">
                <TabsList aria-label="Explanation">
                  <TabsTrigger value="what" testId="hover-tab-what">
                    WHAT
                  </TabsTrigger>
                  <TabsTrigger value="why" testId="hover-tab-why">
                    WHY
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="what" testId="hover-panel-what">
                  <div className="stack" data-gap="1">
                    <code>{payload.what.signature}</code>
                    {payload.what.inferredType !== undefined ? (
                      <p className="muted">Type: {payload.what.inferredType}</p>
                    ) : null}
                    <pre>{payload.what.microExample}</pre>
                    {payload.what.docRefs.length > 0 ? (
                      <ul>
                        {payload.what.docRefs.map((doc) => (
                          <li key={doc.ref}>
                            {doc.ref}
                            {doc.note === undefined ? '' : `: ${doc.note}`}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </TabsContent>
                <TabsContent value="why" testId="hover-panel-why">
                  <div className="stack" data-gap="1">
                    {payload.why.ticketOrSpecRef !== undefined ? (
                      <p>Governed by {payload.why.ticketOrSpecRef}</p>
                    ) : null}
                    {payload.why.specClause !== undefined ? <p>{payload.why.specClause}</p> : null}
                    {payload.why.governingUnits.length > 0 ? (
                      <ul aria-label="Governing units">
                        {payload.why.governingUnits.map((unit) => (
                          <li key={unit}>
                            <code>{unit}</code>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <p className="muted">
                      Callers: {payload.why.callers.length}, callees: {payload.why.callees.length}
                    </p>
                    <p>{payload.why.blastRadiusSummary}</p>
                  </div>
                </TabsContent>
              </Tabs>

              <div className="cluster" data-gap="2" data-wrap="true">
                <Button
                  type="button"
                  size="sm"
                  data-testid="hover-ask"
                  onClick={() => {
                    setAsking((value) => !value);
                  }}
                >
                  Ask a follow-up
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="hover-lock"
                  disabled={!payload.actions.canLockAsPreference || lock.isPending}
                  onClick={handleLock}
                >
                  Lock as my preference
                </Button>
              </div>

              {asking ? (
                <div className="stack" data-gap="1" data-testid="hover-chat">
                  <Textarea
                    aria-label="Follow-up question"
                    data-testid="hover-question"
                    maxLength={HOVER_QUESTION_MAX_LENGTH}
                    value={question}
                    onChange={(event) => {
                      setQuestion(event.target.value);
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    data-testid="hover-send"
                    disabled={question.trim().length === 0 || followUp.isPending}
                    onClick={handleAsk}
                  >
                    Send
                  </Button>
                  {followUp.data !== undefined ? (
                    <p data-testid="hover-answer">{followUp.data.answer}</p>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          <p role="status" aria-live="polite" data-testid="hover-status">
            {notice ?? ''}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

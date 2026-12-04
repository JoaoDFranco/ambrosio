// SPDX-License-Identifier: Apache-2.0
/** Own review cockpit: findings, acceptance criteria, verdicts, instructions and the COMMENT post. */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  isToggleModeOn,
  settingDefault,
  type HumanVerdict,
  type PostedReviewPayload,
  type ReviewFinding,
} from '@ambrosio/schemas';
import { useCallback, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useCreateApproval, useSettings, useToggles } from '../../api/hooks/platform';
import {
  useCreateReviewInstruction,
  useFindingVerdict,
  useFindings,
  usePostOwnReview,
  usePr,
  useReview,
  useStartReview,
} from '../../api/hooks/reviews';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { DiffView } from '../../components/ai/diff-view';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';
import { copyTextToClipboard } from '../../lib/clipboard';
import { HoverExplainerCard } from '../validation/hover-explainer-card';
import { byteRange } from '../validation/hover-range';
import { MonacoReviewPane, type ReviewHoverRange } from '../validation/monaco-review-pane';
import { AcMatrix, type AcRow } from './ac-matrix';
import { FindingsList } from './findings-list';
import {
  OWN_REVIEW_BODY,
  buildOwnReviewPayload,
  bundlePolicyVersion,
  findingId,
  latestRound,
  prRef,
  reviewStaleness,
  type StaleReason,
} from './pr-derivations';

const DEFAULT_ROUND_CAP = settingDefault('review.roundCap');
const SHORT_SHA_LENGTH = 7;

export type ReviewFile = {
  readonly path: string;
  readonly language: string;
  readonly original: string;
  readonly modified: string;
  /** Blob SHA of the modified side; hover explanations are offered only when it is known. */
  readonly blobSha?: string;
};

export type ReviewCockpitProps = {
  readonly files?: readonly ReviewFile[];
  readonly criteria?: readonly AcRow[];
  readonly currentHeadSha?: string;
  readonly currentPolicyVersion?: string;
};

function staleExplanation(reason: StaleReason): string {
  switch (reason) {
    case 'head':
      return 'The pull request head moved since this review ran. Run a new review before posting or recording verdicts.';
    case 'policy':
      return 'The review policy changed since this review ran. Run a new review before posting or recording verdicts.';
    case 'superseded':
      return 'A newer review replaced this one. Open the latest review before posting or recording verdicts.';
    default:
      return assertNever(reason);
  }
}

function reviewCopyText(headSha: string, findings: readonly ReviewFinding[]): string {
  const lines = findings.map(
    (finding) => `${finding.location.path}:${finding.location.startLine} ${finding.claim}`,
  );
  return [OWN_REVIEW_BODY, `Head: ${headSha}`, '', ...lines].join('\n');
}

function expiryFromNow(): string {
  return new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString();
}

type PendingPost = {
  readonly payload: PostedReviewPayload;
  readonly payloadHash: string;
  readonly expiresAt: string;
  readonly findingIds: string[];
};

/** Renders the own review cockpit for the PR and review named by the route. */
export function ReviewCockpit({
  files = [],
  criteria = [],
  currentHeadSha,
  currentPolicyVersion,
}: ReviewCockpitProps): React.JSX.Element {
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const prNumber = Number(params['prId']);
  const prId = Number.isInteger(prNumber) && prNumber > 0 ? prNumber : undefined;
  const reviewId = searchParams.get('review') ?? undefined;

  const prQuery = usePr(prId);
  const reviewQuery = useReview(reviewId);
  const findingsQuery = useFindings(reviewId);
  const settingsQuery = useSettings();
  const togglesQuery = useToggles();
  const startReview = useStartReview();
  const verdict = useFindingVerdict();
  const instruction = useCreateReviewInstruction();
  const createApproval = useCreateApproval();
  const postOwnReview = usePostOwnReview();

  const [instructionText, setInstructionText] = useState('');
  const [pendingPost, setPendingPost] = useState<PendingPost | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const review = reviewQuery.data;
  const findings = useMemo(() => findingsQuery.data?.items ?? [], [findingsQuery.data]);
  const snapshot = prQuery.data?.snapshot;

  const roundCapRaw = settingsQuery.data?.values['review.roundCap'];
  const roundCap =
    typeof roundCapRaw === 'number' && Number.isInteger(roundCapRaw) && roundCapRaw >= 1
      ? roundCapRaw
      : DEFAULT_ROUND_CAP;
  const round = latestRound(findings);
  const capReached = round >= roundCap;

  const postingToggle = togglesQuery.data?.items.find(
    (item) => item.key === 'github.posting.enabled',
  );
  const postingEnabled = postingToggle !== undefined && isToggleModeOn(postingToggle.mode);

  const staleReason =
    review === undefined
      ? null
      : reviewStaleness({ review, findings, currentHeadSha, currentPolicyVersion });
  const stale = staleReason !== null;

  const confirmed = useMemo(
    () =>
      findings.filter(
        (finding) =>
          finding.humanVerdict === 'accepted' &&
          finding.status !== 'dropped' &&
          finding.status !== 'stale',
      ),
    [findings],
  );

  const activeFile = files.find((file) => file.path === selectedPath) ?? files[0] ?? undefined;

  const renderHover = useCallback(
    (range: ReviewHoverRange): React.JSX.Element | null => {
      if (
        snapshot === undefined ||
        activeFile === undefined ||
        activeFile.blobSha === undefined ||
        range.side !== 'modified'
      ) {
        return null;
      }
      return (
        <HoverExplainerCard
          request={{
            repoSlug: snapshot.pr.repo,
            filePath: activeFile.path,
            blobSha: activeFile.blobSha,
            astNodeRange: byteRange(activeFile.modified, range.startLine, range.endLine),
          }}
        />
      );
    },
    [activeFile, snapshot],
  );

  const destination = snapshot === undefined ? '' : prRef(snapshot);
  const canPost =
    review !== undefined &&
    review.status === 'complete' &&
    !stale &&
    postingEnabled &&
    confirmed.length > 0;

  const handleVerdict = useCallback(
    (finding: ReviewFinding, value: HumanVerdict): void => {
      if (review === undefined || stale) {
        return;
      }
      setNotice(null);
      verdict.mutate(
        { id: findingId(finding), reviewId: review.id, verdict: value, headSha: review.headSha },
        {
          onError: (error) => {
            setNotice(error.title);
          },
        },
      );
    },
    [review, stale, verdict],
  );

  const handleOpenPost = useCallback((): void => {
    if (review === undefined || !canPost) {
      return;
    }
    const payload = buildOwnReviewPayload(review.headSha, confirmed);
    setPendingPost({
      payload,
      payloadHash: hashPayload(payload),
      expiresAt: expiryFromNow(),
      findingIds: confirmed.map(findingId),
    });
  }, [canPost, confirmed, review]);

  const handleConfirmPost = useCallback((): void => {
    if (review === undefined || pendingPost === null) {
      return;
    }
    const current = pendingPost;
    void (async (): Promise<void> => {
      try {
        const approval = await createApproval.mutateAsync({
          action: 'github.review.own',
          payload: current.payload,
          binding: { headSha: review.headSha },
        });
        await postOwnReview.mutateAsync({
          reviewId: review.id,
          headSha: review.headSha,
          findingIds: current.findingIds,
          approvalId: approval.id,
        });
        setNotice('Review posted as a COMMENT.');
      } catch (error: unknown) {
        setNotice(
          isApiError(error)
            ? `${error.title}. Re-open the confirmation to try again.`
            : 'Posting failed. Re-open the confirmation to try again.',
        );
      } finally {
        setPendingPost(null);
      }
    })();
  }, [createApproval, pendingPost, postOwnReview, review]);

  const handleCopy = useCallback((): void => {
    if (review === undefined) {
      return;
    }
    void copyTextToClipboard(reviewCopyText(review.headSha, confirmed)).then((copied) => {
      setNotice(copied ? 'Review copied.' : 'Copy failed.');
    });
  }, [confirmed, review]);

  const handleStart = useCallback((): void => {
    if (prId === undefined) {
      return;
    }
    startReview.mutate(
      { prId },
      {
        onSuccess: (started) => {
          setSearchParams({ review: started.id });
        },
        onError: (error) => {
          setNotice(error.title);
        },
      },
    );
  }, [prId, setSearchParams, startReview]);

  const handleSendInstruction = useCallback((): void => {
    if (review === undefined || capReached || instructionText.trim().length === 0) {
      return;
    }
    instruction.mutate(
      { reviewId: review.id, body: instructionText.trim() },
      {
        onSuccess: () => {
          setInstructionText('');
        },
        onError: (error) => {
          setNotice(error.title);
        },
      },
    );
  }, [capReached, instruction, instructionText, review]);

  const policyVersion = bundlePolicyVersion(findings);

  if (prId === undefined) {
    return <EmptyState title="Unknown pull request" description="The review link is malformed." />;
  }

  const diffFallback = (
    <DiffView
      headSha={review?.headSha ?? ''}
      findings={findings}
      onSelectFinding={(finding) => {
        setSelectedPath(finding.location.path);
      }}
      loading={reviewQuery.isLoading || findingsQuery.isLoading}
    />
  );

  return (
    <div className="stack" data-gap="4" data-testid="review-cockpit">
      <header className="stack" data-gap="2">
        <h1>{snapshot?.pr.title ?? 'Review'}</h1>
        <div className="cluster muted" data-gap="3" data-wrap="true">
          {destination.length > 0 ? <span>{destination}</span> : null}
          {review !== undefined ? (
            <span data-testid="review-head-sha" title={review.headSha}>
              Head {review.headSha.slice(0, SHORT_SHA_LENGTH)}
            </span>
          ) : null}
          <span data-testid="review-policy-version">Policy {policyVersion ?? 'none yet'}</span>
          <Badge data-testid="review-round">
            Round {round} of {roundCap}
          </Badge>
        </div>
      </header>

      {prQuery.isLoading || reviewQuery.isLoading ? <Skeleton lines={3} /> : null}
      {reviewQuery.isError ? <p role="alert">{reviewQuery.error.title}</p> : null}
      {notice !== null ? <p role="status">{notice}</p> : null}

      {reviewId === undefined ? (
        <EmptyState
          title="No review yet"
          description="Start a review of the current head to see findings."
          action={
            <Button
              type="button"
              variant="primary"
              data-testid="review-start"
              loading={startReview.isPending}
              onClick={handleStart}
            >
              Start review
            </Button>
          }
        />
      ) : null}

      {staleReason !== null ? (
        <div role="alert" data-testid="review-stale-banner" className="stack" data-gap="2">
          <p>{staleExplanation(staleReason)}</p>
          <Button
            type="button"
            data-testid="review-rereview"
            loading={startReview.isPending}
            onClick={handleStart}
          >
            Run a new review
          </Button>
        </div>
      ) : null}

      {review !== undefined ? (
        <div className="split" data-gap="4">
          <div className="stack" data-gap="4">
            <FindingsList
              findings={findings}
              stale={stale}
              pendingFindingId={verdict.isPending ? verdict.variables?.id : undefined}
              onVerdict={handleVerdict}
              onSelect={(finding) => {
                setSelectedPath(finding.location.path);
              }}
            />
            <AcMatrix rows={criteria} />

            <section className="stack" data-gap="2" aria-label="Instructions">
              <h3>Instructions for the next round</h3>
              <Textarea
                aria-label="Instructions for the next round"
                data-testid="review-instruction-input"
                value={instructionText}
                disabled={capReached}
                onChange={(event) => {
                  setInstructionText(event.target.value);
                }}
              />
              {capReached ? (
                <p className="muted" data-testid="review-instruction-capped">
                  The round limit of {roundCap} is reached, so no further instructions can be sent.
                </p>
              ) : null}
              <Button
                type="button"
                data-testid="review-instruction-send"
                disabled={capReached || instructionText.trim().length === 0}
                loading={instruction.isPending}
                onClick={handleSendInstruction}
              >
                Send instructions
              </Button>
            </section>

            <section className="cluster" data-gap="2" data-wrap="true" aria-label="Post review">
              <Button
                type="button"
                variant="primary"
                data-testid="review-post"
                disabled={!canPost}
                onClick={handleOpenPost}
              >
                Post comments to GitHub
              </Button>
              {!postingEnabled ? (
                <>
                  <p className="muted">Posting is turned off, so the review can only be copied.</p>
                  <Button
                    type="button"
                    data-testid="review-copy"
                    disabled={confirmed.length === 0}
                    onClick={handleCopy}
                  >
                    Copy review
                  </Button>
                </>
              ) : null}
            </section>
          </div>

          <div className="stack" data-gap="2">
            {files.length > 1 ? (
              <div
                className="cluster"
                data-gap="2"
                data-wrap="true"
                role="group"
                aria-label="Files"
              >
                {files.map((file) => (
                  <Button
                    key={file.path}
                    type="button"
                    size="sm"
                    variant={file.path === activeFile?.path ? 'primary' : 'ghost'}
                    onClick={() => {
                      setSelectedPath(file.path);
                    }}
                  >
                    {file.path}
                  </Button>
                ))}
              </div>
            ) : null}
            {activeFile !== undefined ? (
              <MonacoReviewPane
                original={activeFile.original}
                modified={activeFile.modified}
                language={activeFile.language}
                path={activeFile.path}
                fallback={diffFallback}
                renderHover={renderHover}
              />
            ) : (
              diffFallback
            )}
          </div>
        </div>
      ) : null}

      <ConfirmWriteDialog
        open={pendingPost !== null}
        action="github.review.own"
        destination={destination}
        payload={pendingPost?.payload ?? {}}
        payloadHash={pendingPost?.payloadHash ?? ''}
        expiresAt={pendingPost?.expiresAt ?? new Date().toISOString()}
        headSha={review?.headSha}
        summary={`Post a COMMENT review on ${destination} at head ${review?.headSha ?? ''}.`}
        pending={createApproval.isPending || postOwnReview.isPending}
        onConfirm={handleConfirmPost}
        onCancel={() => {
          setPendingPost(null);
        }}
      />
    </div>
  );
}

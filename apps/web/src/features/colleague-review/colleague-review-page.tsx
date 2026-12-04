// SPDX-License-Identifier: Apache-2.0
/** Colleague review: triage suggested comments, preview the COMMENT review, post or copy it. */

import { APPROVAL_TTL_MINUTES, isToggleModeOn, type ReviewCommentDraft } from '@ambrosio/schemas';
import { useCallback, useMemo, useState } from 'react';
import { useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useCreateApproval, useToggles } from '../../api/hooks/platform';
import {
  useDraftExternalReviewComments,
  useExternalReview,
  usePostExternalReview,
} from '../../api/hooks/reviews';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { Badge } from '../../components/ui/badge';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  buildColleaguePayload,
  isInlineDraft,
  previewText,
  type ColleaguePayload,
} from './colleague-payload';
import { CommentPreview } from './comment-preview';
import { TriageList, type TriageItem } from './triage-list';

const SHORT_SHA_LENGTH = 7;

export type ExistingComment = {
  readonly path: string;
  readonly line: number;
};

export type ColleagueReviewPageProps = {
  readonly initialDrafts?: readonly ReviewCommentDraft[];
  readonly existingComments?: readonly ExistingComment[];
  readonly notLoadedFiles?: readonly string[];
};

type PendingPost = ColleaguePayload & {
  readonly expiresAt: string;
  readonly drafts: readonly ReviewCommentDraft[];
};

function toggleOn(
  items:
    | readonly { readonly key: string; readonly mode: Parameters<typeof isToggleModeOn>[0] }[]
    | undefined,
  key: string,
): boolean {
  const item = items?.find((candidate) => candidate.key === key);
  return item !== undefined && isToggleModeOn(item.mode);
}

type InlineState = {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly body: string;
  readonly originalBody: string;
  readonly included: boolean;
};

function toInlineState(draft: ReviewCommentDraft, index: number): InlineState | null {
  if (!isInlineDraft(draft)) {
    return null;
  }
  return {
    id: `${draft.finding}-${index}`,
    path: draft.path,
    line: draft.line,
    body: draft.body,
    originalBody: draft.body,
    included: true,
  };
}

function toDraft(
  state: InlineState,
  findingByState: ReadonlyMap<string, string>,
): ReviewCommentDraft {
  const finding = findingByState.get(state.id) ?? state.id;
  if (!state.included) {
    return { finding, decision: 'drop' };
  }
  return {
    kind: 'comment',
    finding,
    decision: state.body === state.originalBody ? 'post' : 'edit',
    path: state.path,
    line: state.line,
    side: 'RIGHT',
    body: state.body,
  };
}

/** Renders one colleague review by id. */
export function ColleagueReviewPage({
  initialDrafts = [],
  existingComments = [],
  notLoadedFiles = [],
}: ColleagueReviewPageProps): React.JSX.Element {
  const params = useParams();
  const reviewId = params['id'];
  const reviewQuery = useExternalReview(reviewId);
  const togglesQuery = useToggles();
  const saveDrafts = useDraftExternalReviewComments();
  const postReview = usePostExternalReview();
  const createApproval = useCreateApproval();

  const [rows, setRows] = useState<readonly InlineState[]>(() =>
    initialDrafts.flatMap((draft, index) => {
      const state = toInlineState(draft, index);
      return state === null ? [] : [state];
    }),
  );
  const findingByState = useMemo(
    () =>
      new Map(
        initialDrafts.flatMap((draft, index) =>
          isInlineDraft(draft) ? [[`${draft.finding}-${index}`, draft.finding] as const] : [],
        ),
      ),
    [initialDrafts],
  );
  const [pendingPost, setPendingPost] = useState<PendingPost | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const review = reviewQuery.data;
  const toggles = togglesQuery.data?.items;
  const postEnabled = toggleOn(toggles, 'review.others.post');
  const executeEnabled = toggleOn(toggles, 'review.others.execute');
  const disclosureOn = toggleOn(toggles, 'review.others.disclosure');

  const raised = useMemo(
    () => new Set(existingComments.map((comment) => `${comment.path}:${comment.line}`)),
    [existingComments],
  );

  const items: readonly TriageItem[] = useMemo(
    () =>
      rows.map((row) => ({
        id: row.id,
        path: row.path,
        line: row.line,
        body: row.body,
        included: row.included,
        alreadyRaised: raised.has(`${row.path}:${row.line}`),
      })),
    [rows, raised],
  );

  const allDrafts = useMemo(
    () => rows.map((row) => toDraft(row, findingByState)),
    [rows, findingByState],
  );
  const includedCount = rows.filter((row) => row.included).length;
  const preview = useMemo(
    () =>
      review === undefined ? null : buildColleaguePayload(review.headSha, allDrafts, disclosureOn),
    [allDrafts, disclosureOn, review],
  );
  const destination = review === undefined ? '' : `pull request ${review.prId}`;
  const sandboxRan =
    review !== undefined && review.brief.execution === 'sandboxed' && executeEnabled;

  const handleOpenPost = useCallback((): void => {
    if (review === undefined || preview === null || !postEnabled || includedCount === 0) {
      return;
    }
    setNotice(null);
    setPendingPost({
      ...preview,
      drafts: allDrafts,
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
    });
  }, [allDrafts, includedCount, postEnabled, preview, review]);

  const handleConfirmPost = useCallback((): void => {
    if (review === undefined || pendingPost === null) {
      return;
    }
    const current = pendingPost;
    void (async (): Promise<void> => {
      try {
        const saved = await saveDrafts.mutateAsync({ id: review.id, drafts: [...current.drafts] });
        if (saved.payloadHash !== current.payloadHash) {
          setNotice('The review changed on the server. Check the preview and try again.');
          return;
        }
        const approval = await createApproval.mutateAsync({
          action: 'github.review.colleague',
          payload: current.payload,
          binding: { headSha: review.headSha },
        });
        await postReview.mutateAsync({
          id: review.id,
          headSha: review.headSha,
          payloadHash: current.payloadHash,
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
  }, [createApproval, pendingPost, postReview, review, saveDrafts]);

  const handleCopy = useCallback((): void => {
    if (preview === null) {
      return;
    }
    void copyTextToClipboard(previewText(preview.payload)).then((copied) => {
      setNotice(copied ? 'Review copied.' : 'Copy failed.');
    });
  }, [preview]);

  if (reviewId === undefined) {
    return <EmptyState title="Unknown review" description="The review link is malformed." />;
  }

  return (
    <div className="stack" data-gap="4" data-testid="colleague-review-page">
      <h1>Colleague review</h1>
      {reviewQuery.isLoading ? <Skeleton lines={3} /> : null}
      {reviewQuery.isError ? <p role="alert">{reviewQuery.error.title}</p> : null}
      {notice !== null ? <p role="status">{notice}</p> : null}

      {review !== undefined && preview !== null ? (
        <>
          <header className="cluster muted" data-gap="3" data-wrap="true">
            <span data-testid="colleague-head-sha" title={review.headSha}>
              Head {review.headSha.slice(0, SHORT_SHA_LENGTH)}
            </span>
            <Badge>{review.status}</Badge>
            <span data-testid="colleague-budget">
              Comments {includedCount} of {review.brief.commentBudget}
            </span>
            <span data-testid="colleague-execution">
              {sandboxRan ? 'Sandboxed execution ran' : 'Sandboxed execution did not run'}
            </span>
          </header>

          {notLoadedFiles.length > 0 ? (
            <section
              className="stack"
              data-gap="2"
              data-testid="colleague-not-loaded"
              aria-label="Files not loaded"
            >
              <h2>Agent configuration changed</h2>
              <ul>
                {notLoadedFiles.map((path) => (
                  <li key={path}>
                    {path} <Badge tone="warning">not loaded</Badge>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <TriageList
            items={items}
            disabled={review.status === 'posted'}
            onIncludedChange={(id, included) => {
              setRows((current) =>
                current.map((row) => (row.id === id ? { ...row, included } : row)),
              );
            }}
            onBodyChange={(id, body) => {
              setRows((current) => current.map((row) => (row.id === id ? { ...row, body } : row)));
            }}
          />

          <CommentPreview
            payload={preview.payload}
            headSha={review.headSha}
            destination={destination}
            postEnabled={postEnabled && review.status !== 'posted'}
            pending={saveDrafts.isPending || createApproval.isPending || postReview.isPending}
            onPost={handleOpenPost}
            onCopy={handleCopy}
          />
        </>
      ) : null}

      <ConfirmWriteDialog
        open={pendingPost !== null}
        action="github.review.colleague"
        destination={destination}
        payload={pendingPost?.payload ?? {}}
        payloadHash={pendingPost?.payloadHash ?? ''}
        expiresAt={pendingPost?.expiresAt ?? new Date().toISOString()}
        headSha={review?.headSha}
        summary={`Post a COMMENT review on ${destination} at head ${review?.headSha ?? ''}.`}
        pending={saveDrafts.isPending || createApproval.isPending || postReview.isPending}
        onConfirm={handleConfirmPost}
        onCancel={() => {
          setPendingPost(null);
        }}
      />
    </div>
  );
}

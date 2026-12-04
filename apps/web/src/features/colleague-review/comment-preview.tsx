// SPDX-License-Identifier: Apache-2.0
/** Final colleague review body. The event is always COMMENT; posting needs the server toggle. */

import type { PostedReviewPayload } from '@ambrosio/schemas';

import { Button } from '../../components/ui/button';

export type CommentPreviewProps = {
  readonly payload: PostedReviewPayload;
  readonly headSha: string;
  readonly destination: string;
  readonly postEnabled: boolean;
  readonly pending: boolean;
  readonly onPost: () => void;
  readonly onCopy: () => void;
};

export function CommentPreview({
  payload,
  headSha,
  destination,
  postEnabled,
  pending,
  onPost,
  onCopy,
}: CommentPreviewProps): React.JSX.Element {
  return (
    <section
      className="stack"
      data-gap="3"
      data-testid="colleague-comment-preview"
      aria-label="Review preview"
    >
      <h2>Review preview</h2>
      <p className="muted">
        Event: <strong>COMMENT</strong> on {destination} at head {headSha.slice(0, 7)}
      </p>
      {payload.body.length > 0 ? <blockquote>{payload.body}</blockquote> : null}
      {payload.comments.length === 0 ? (
        <p className="muted">No comments are included.</p>
      ) : (
        <ul className="stack" data-gap="2">
          {payload.comments.map((comment) => (
            <li key={`${comment.path}:${comment.line}:${comment.body}`}>
              <strong>
                {comment.path}:{comment.line}
              </strong>
              <blockquote>{comment.body}</blockquote>
            </li>
          ))}
        </ul>
      )}
      <div className="cluster" data-gap="2" data-wrap="true">
        {postEnabled ? (
          <Button
            type="button"
            variant="primary"
            data-testid="colleague-post"
            disabled={payload.comments.length === 0}
            loading={pending}
            onClick={onPost}
          >
            Post comments to GitHub
          </Button>
        ) : (
          <>
            <Button
              type="button"
              data-testid="colleague-post"
              disabled
              title="Posting to colleague pull requests is turned off"
            >
              Post comments to GitHub
            </Button>
            <Button type="button" data-testid="colleague-copy" onClick={onCopy}>
              Copy review
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

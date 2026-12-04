// SPDX-License-Identifier: Apache-2.0
/** Verification cockpit: claims checked against code, schema or source with single-key verdicts. */

import { assertNever } from '@ambrosio/kernel';
import {
  COCKPIT_MODES,
  type CockpitClaim,
  type CockpitModeValue,
  type CockpitVerdictRequest,
} from '@ambrosio/schemas';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useCockpitSession, useCockpitVerdict } from '../../api/hooks/validation-v2';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';
import { DEFAULT_LIST_NEXT, DEFAULT_LIST_PREVIOUS } from '../../lib/shortcuts';
import { useKeyMap } from '../../lib/use-key-map';
import { HoverExplainerCard } from './hover-explainer-card';
import { byteRange } from './hover-range';
import { MonacoReviewPane, type ReviewHoverRange } from './monaco-review-pane';

export type CockpitEvidence =
  | {
      readonly kind: 'code';
      readonly repoSlug: string;
      readonly blobSha: string;
      readonly path: string;
      readonly language: string;
      readonly content: string;
    }
  | { readonly kind: 'excerpt'; readonly label: string; readonly text: string };

export type VerificationCockpitPageProps = {
  readonly evidence?: CockpitEvidence;
};

type Verdict = CockpitVerdictRequest['verdict'];
type Badges = CockpitClaim['badges'][number];
type Span = NonNullable<CockpitClaim['span']>;

const GROUND_TRUTH_CHANGED = 'The code changed since you looked; reload this claim.';

function isMode(value: string | null): value is CockpitModeValue {
  return value !== null && (COCKPIT_MODES as readonly string[]).includes(value);
}

function modeLabel(mode: CockpitModeValue): string {
  switch (mode) {
    case 'claim_vs_code':
      return 'Claim vs code';
    case 'doc_vs_schema':
      return 'Doc vs schema';
    case 'artifact_vs_source':
      return 'Artifact vs source';
    default:
      return assertNever(mode);
  }
}

function badgeLabel(kind: Badges['kind']): string {
  switch (kind) {
    case 'symbol_exists':
      return 'symbol exists';
    case 'signature_matches':
      return 'signature matches';
    case 'unreferenced_claim':
      return 'unreferenced';
    case 'column_known':
      return 'column known';
    case 'type_matches':
      return 'type matches';
    case 'partition_matches':
      return 'partition matches';
    case 'grain_matches':
      return 'grain matches';
    case 'quote_found':
      return 'quote found';
    default:
      return assertNever(kind);
  }
}

function badgeTone(badge: Badges): BadgeTone {
  if (badge.kind === 'unreferenced_claim') {
    return badge.passed ? 'warning' : 'neutral';
  }
  return badge.passed ? 'success' : 'danger';
}

function spanLabel(span: Span | null): string {
  if (span === null) {
    return 'No evidence span';
  }
  switch (span.kind) {
    case 'lines':
      return `Lines ${span.startLine} to ${span.endLine}`;
    case 'columns':
      return `Columns ${span.columns.join(', ')}`;
    case 'quote':
      return `Quote at characters ${span.start} to ${span.end}`;
    default:
      return assertNever(span);
  }
}

function verdictText(verdict: Verdict): string {
  switch (verdict) {
    case 'verify':
      return 'verified';
    case 'dispute':
      return 'disputed';
    case 'dispatch_fixer':
      return 'sent to the fixer';
    default:
      return assertNever(verdict);
  }
}

/** Lists the claims of one session and records verdicts bound to the ground-truth SHA seen at render. */
export function VerificationCockpitPage({
  evidence,
}: VerificationCockpitPageProps): React.JSX.Element {
  const params = useParams();
  const [searchParams] = useSearchParams();
  const sessionId = params['sessionId'];
  const modeParam = searchParams.get('mode');
  const mode: CockpitModeValue = isMode(modeParam) ? modeParam : 'claim_vs_code';
  const session = useCockpitSession(sessionId, mode);
  const verdict = useCockpitVerdict();

  const [selected, setSelected] = useState(0);
  const [disputing, setDisputing] = useState(false);
  const [correction, setCorrection] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Readonly<Record<string, Verdict>>>({});

  const data = session.data;
  const claims = useMemo(() => data?.claims ?? [], [data]);
  const current = claims[Math.min(selected, Math.max(0, claims.length - 1))];
  const pending = verdict.isPending;
  const refetchSession = session.refetch;

  const currentId = current?.claimId;
  useEffect(() => {
    setDisputing(false);
    setCorrection('');
  }, [currentId]);

  const send = useCallback(
    (action: Verdict, text?: string): void => {
      if (data === undefined || current === undefined || pending) {
        return;
      }
      const request: CockpitVerdictRequest = {
        mode: data.mode,
        claimId: current.claimId,
        verdict: action,
        baseRev: data.baseRev,
        payloadHash: data.payloadHash,
        groundTruthSha: data.groundTruthSha,
        ...(text === undefined ? {} : { correction: text }),
      };
      setNotice(null);
      verdict.mutate(request, {
        onSuccess: () => {
          setOutcomes((previous) => ({ ...previous, [request.claimId]: action }));
          setDisputing(false);
          setCorrection('');
          setNotice(`Claim ${request.claimId} ${verdictText(action)}.`);
        },
        onError: (error) => {
          if (isApiError(error) && error.status === 409 && error.code === 'ground_truth_changed') {
            setNotice(GROUND_TRUTH_CHANGED);
            void refetchSession();
            return;
          }
          setNotice(error.title);
        },
      });
    },
    [current, data, pending, refetchSession, verdict],
  );

  const step = useCallback(
    (delta: number): void => {
      setSelected((index) => Math.min(Math.max(0, claims.length - 1), Math.max(0, index + delta)));
    },
    [claims.length],
  );

  const commands = useMemo<Readonly<Record<string, () => void>>>(
    () => ({
      [DEFAULT_LIST_NEXT]: () => {
        step(1);
      },
      [DEFAULT_LIST_PREVIOUS]: () => {
        step(-1);
      },
      V: () => {
        send('verify');
      },
      D: () => {
        setDisputing(true);
      },
      F: () => {
        send('dispatch_fixer');
      },
    }),
    [send, step],
  );
  useKeyMap(commands, current !== undefined);

  const renderHover = useCallback(
    (range: ReviewHoverRange): React.JSX.Element | null => {
      if (evidence?.kind !== 'code') {
        return null;
      }
      return (
        <HoverExplainerCard
          request={{
            repoSlug: evidence.repoSlug,
            filePath: evidence.path,
            blobSha: evidence.blobSha,
            astNodeRange: byteRange(evidence.content, range.startLine, range.endLine),
          }}
        />
      );
    },
    [evidence],
  );

  const failing = claims.filter((claim) => claim.badges.some((badge) => !badge.passed)).length;

  return (
    <div className="stack" data-gap="4" data-testid="cockpit-page">
      <header className="stack" data-gap="2">
        <h1>Verification cockpit</h1>
        <div className="cluster" data-gap="2" data-wrap="true">
          <Badge tone="info" data-testid="cockpit-mode">
            {modeLabel(mode)}
          </Badge>
          <span className="muted" data-testid="cockpit-headline">
            {claims.length} {claims.length === 1 ? 'claim' : 'claims'}, {failing} with a failed
            check.
          </span>
        </div>
        <p className="muted">
          Keys: j and k move between claims, v verifies, d disputes, f sends the claim to the fixer.
        </p>
      </header>

      <p role="status" aria-live="polite" data-testid="cockpit-status">
        {notice ?? ''}
      </p>

      {session.isLoading ? <Skeleton lines={5} /> : null}
      {session.isError ? <p role="alert">{session.error.title}</p> : null}
      {session.isSuccess && claims.length === 0 ? (
        <EmptyState title="No claims" description="This session has no claims to verify." />
      ) : null}

      {data !== undefined && claims.length > 0 ? (
        <div className="split" data-gap="4">
          <ul className="stack" data-gap="2" aria-label="Claims" data-testid="cockpit-claims">
            {claims.map((claim, index) => (
              <li
                key={claim.claimId}
                className="work-row stack"
                data-gap="1"
                data-testid={`cockpit-claim-${claim.claimId}`}
                data-selected={claim.claimId === current?.claimId ? 'true' : 'false'}
                aria-current={claim.claimId === current?.claimId ? 'true' : undefined}
              >
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setSelected(index);
                  }}
                >
                  {claim.text}
                </Button>
                <div className="cluster" data-gap="1" data-wrap="true">
                  {claim.badges.map((badge) => (
                    <Badge
                      key={badge.kind}
                      tone={badgeTone(badge)}
                      data-testid={`cockpit-badge-${claim.claimId}-${badge.kind}`}
                    >
                      {badgeLabel(badge.kind)}
                    </Badge>
                  ))}
                  {outcomes[claim.claimId] !== undefined ? (
                    <Badge tone="accent" data-testid={`cockpit-outcome-${claim.claimId}`}>
                      {verdictText(outcomes[claim.claimId] ?? 'verify')}
                    </Badge>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>

          <div className="stack" data-gap="2" data-testid="cockpit-evidence">
            <p className="muted">{spanLabel(current?.span ?? null)}</p>
            {evidence?.kind === 'code' ? (
              <MonacoReviewPane
                original={evidence.content}
                modified={evidence.content}
                language={evidence.language}
                path={evidence.path}
                renderHover={renderHover}
              />
            ) : evidence?.kind === 'excerpt' ? (
              <figure>
                <figcaption>{evidence.label}</figcaption>
                <pre>{evidence.text}</pre>
              </figure>
            ) : (
              <p className="muted">No evidence was provided for this session.</p>
            )}

            <div className="cluster" data-gap="2" data-wrap="true">
              <Button
                type="button"
                variant="primary"
                data-testid="cockpit-verify"
                aria-keyshortcuts="v"
                disabled={pending || current === undefined}
                onClick={() => {
                  send('verify');
                }}
              >
                Verify
              </Button>
              <Button
                type="button"
                data-testid="cockpit-dispute"
                aria-keyshortcuts="d"
                disabled={pending || current === undefined}
                onClick={() => {
                  setDisputing(true);
                }}
              >
                Dispute
              </Button>
              <Button
                type="button"
                data-testid="cockpit-fixer"
                aria-keyshortcuts="f"
                disabled={pending || current === undefined}
                onClick={() => {
                  send('dispatch_fixer');
                }}
              >
                Dispatch fixer
              </Button>
            </div>

            {disputing ? (
              <div className="stack" data-gap="2" data-testid="cockpit-correction-panel">
                <label className="stack" data-gap="1">
                  <span>Correction</span>
                  <Textarea
                    data-testid="cockpit-correction"
                    value={correction}
                    onChange={(event) => {
                      setCorrection(event.target.value);
                    }}
                  />
                </label>
                <div className="cluster" data-gap="2">
                  <Button
                    type="button"
                    variant="primary"
                    data-testid="cockpit-correction-submit"
                    disabled={pending || correction.trim().length === 0}
                    onClick={() => {
                      send('dispute', correction.trim());
                    }}
                  >
                    Send dispute
                  </Button>
                  <Button
                    type="button"
                    onClick={() => {
                      setDisputing(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

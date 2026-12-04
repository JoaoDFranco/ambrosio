// SPDX-License-Identifier: Apache-2.0
/** Transfer book studio: reviewed reading, per-unit choices and an approval-bound changeset request. */

import { hashPayload } from '@ambrosio/kernel';
import { TRANSFER_MODES, type TransferMode } from '@ambrosio/schemas';
import { useState } from 'react';
import { useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import {
  useInjectTransferBook,
  useTransferBook,
  useVerifyTransferBook,
} from '../../api/hooks/federation-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { useApprovedWrite } from '../catalogue/approved-write';
import { BookReaderPane } from '../library/book-reader-pane';

export const UNIT_CHOICES = ['inject', 'skip', 'adapt'] as const;
export type UnitChoice = (typeof UNIT_CHOICES)[number];

export const TARGET_BADGES = ['ADD', 'DUPLICATE', 'CORROBORATE', 'CONTEST'] as const;
export type TargetBadge = (typeof TARGET_BADGES)[number];

const CHOICE_LABELS: Readonly<Record<UnitChoice, string>> = {
  inject: 'Inject',
  skip: 'Skip',
  adapt: 'Adapt scope',
};

const MODE_LABELS: Readonly<Record<TransferMode, string>> = {
  team_to_personal_onboarding: 'Onboarding to a personal brain',
  team_to_team_inject: 'Team-to-team inject',
};

export type TransferBookStudioPageProps = {
  /** How each cited unit relates to the target brain, when the target has been checked. */
  readonly targetBadges?: Readonly<Record<string, TargetBadge>>;
};

export function TransferBookStudioPage({
  targetBadges = {},
}: TransferBookStudioPageProps): React.JSX.Element {
  const params = useParams();
  const bookId = params['bookId'];
  const book = useTransferBook(bookId);
  const verify = useVerifyTransferBook();
  const inject = useInjectTransferBook();
  const approved = useApprovedWrite();
  const [choices, setChoices] = useState<Readonly<Record<string, UnitChoice>>>({});
  const [baseRev, setBaseRev] = useState('0');
  const [needsReview, setNeedsReview] = useState(false);
  const [result, setResult] = useState<string | undefined>();

  if (bookId === undefined) {
    return <EmptyState title="No transfer book selected" testId="transfer-studio" />;
  }
  if (book.isLoading) {
    return (
      <div data-testid="transfer-studio" aria-label="Loading transfer book">
        <Skeleton />
      </div>
    );
  }
  if (book.isError || book.data === undefined) {
    return (
      <div data-testid="transfer-studio" role="alert">
        The transfer book could not be loaded.
      </div>
    );
  }

  const data = book.data;
  const units = data.citedUnitRevs;
  const choiceOf = (unit: string): UnitChoice => choices[unit] ?? 'skip';
  const selected = units.filter((unit) => choiceOf(unit) !== 'skip');
  const rev = Number(baseRev);
  const revValid = Number.isInteger(rev) && rev >= 0;

  const requestChangeset = (): void => {
    const payload = {
      transferId: data.id,
      bookAstSha256: data.bookAstSha256,
      baseRev: rev,
    };
    const payloadHash = hashPayload(payload);
    setNeedsReview(false);
    approved.request({
      action: 'brain.promote',
      destination: data.targetBrain,
      summary: `Create a changeset from ${selected.length} reviewed unit${selected.length === 1 ? '' : 's'} into ${data.targetBrain}.`,
      payload,
      run: async (approvalId) => {
        try {
          const response = await inject.mutateAsync({
            id: data.id,
            request: { bookAstSha256: data.bookAstSha256, baseRev: rev, payloadHash, approvalId },
          });
          setResult(
            response.changesetId === null
              ? `${response.promoted.length} promoted, ${response.blocked.length} blocked.`
              : `Changeset ${response.changesetId} created.`,
          );
        } catch (cause) {
          if (isApiError(cause) && cause.status === 409) {
            setNeedsReview(true);
            return;
          }
          throw cause;
        }
      },
    });
  };

  return (
    <div className="stack" data-gap="4" data-testid="transfer-studio">
      <h1>Transfer book: {data.topic}</h1>
      <div className="cluster" data-gap="3">
        <label className="cluster" data-gap="2">
          <span className="field-label">Mode</span>
          <select
            className="input"
            data-testid="transfer-mode"
            value={data.mode}
            disabled
            onChange={() => undefined}
          >
            {TRANSFER_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </label>
        <span className="muted" data-testid="transfer-mode-note">
          The mode is fixed when the book is created.
        </span>
        <Badge>{data.sourceBrain}</Badge>
        <span aria-hidden="true">to</span>
        <Badge>{data.targetBrain}</Badge>
        <Badge tone="info">{data.status}</Badge>
      </div>
      {needsReview ? (
        <div role="alert" className="banner" data-testid="transfer-rereview">
          The book changed after you reviewed it. Re-read the book and review your choices again
          before creating a changeset.
        </div>
      ) : null}
      {approved.error !== null ? (
        <p role="alert" data-testid="transfer-error">
          {approved.error}
        </p>
      ) : null}
      {result !== undefined ? (
        <p role="status" data-testid="transfer-result">
          {result}
        </p>
      ) : null}
      <div className="cluster" data-gap="4">
        <div className="stack" data-gap="3">
          <BookReaderPane bookKey={data.bookSlug} />
        </div>
        <aside className="stack" data-gap="3" aria-label="Evidence" data-testid="transfer-evidence">
          {units.map((unit) => {
            const badge = targetBadges[unit];
            return (
              <Card key={unit} as="article" heading={unit} data-testid={`transfer-unit-${unit}`}>
                {badge !== undefined ? (
                  <Badge
                    tone={badge === 'CONTEST' ? 'danger' : 'info'}
                    data-testid={`transfer-badge-${unit}`}
                  >
                    {badge}
                  </Badge>
                ) : null}
                <div
                  className="cluster"
                  data-gap="2"
                  role="group"
                  aria-label={`Choice for ${unit}`}
                >
                  {UNIT_CHOICES.map((choice) => (
                    <Button
                      key={choice}
                      size="sm"
                      data-testid={`transfer-unit-${unit}-${choice}`}
                      aria-pressed={choiceOf(unit) === choice}
                      onClick={() => {
                        setChoices({ ...choices, [unit]: choice });
                      }}
                    >
                      {CHOICE_LABELS[choice]}
                    </Button>
                  ))}
                </div>
              </Card>
            );
          })}
          <Card heading="Unknown unknowns" data-testid="transfer-gaps">
            {verify.data === undefined ? (
              <p className="muted">Verify the book to list paragraphs it cannot back.</p>
            ) : verify.data.failures.length === 0 ? (
              <p>No gaps found.</p>
            ) : (
              <ul>
                {verify.data.failures.map((failure) => (
                  <li key={`${failure.paragraphId}-${failure.reason}`}>
                    {failure.paragraphId}: {failure.reason}
                  </li>
                ))}
              </ul>
            )}
            <Button
              size="sm"
              data-testid="transfer-verify"
              loading={verify.isPending}
              onClick={() => {
                verify.mutate(data.id);
              }}
            >
              Verify book
            </Button>
          </Card>
        </aside>
      </div>
      <p className="muted" data-testid="transfer-choices-note">
        Your inject, skip and adapt marks are a review aid. The approval covers the whole reviewed
        book; the service injects every cited unit that passes its gates.
      </p>
      <div className="cluster" data-gap="3">
        <label className="cluster" data-gap="2">
          <span className="field-label">Target brain revision</span>
          <Input
            type="number"
            min={0}
            data-testid="transfer-base-rev"
            value={baseRev}
            onChange={(event) => {
              setBaseRev(event.target.value);
            }}
          />
        </label>
        <Button
          variant="primary"
          data-testid="transfer-create-changeset"
          disabled={!revValid || selected.length === 0}
          loading={inject.isPending}
          onClick={requestChangeset}
        >
          Create changeset
        </Button>
      </div>
      {approved.dialog}
    </div>
  );
}

// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the verification cockpit. */

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { VerificationCockpitPage, type CockpitEvidence } from './verification-cockpit-page';

const hooks = vi.hoisted(() => ({
  useCockpitSession: vi.fn(),
  useCockpitVerdict: vi.fn(),
  useHoverExplain: vi.fn(),
  useHoverFollowUp: vi.fn(),
  useLockHoverPreference: vi.fn(),
}));

vi.mock('../../api/hooks/validation-v2', () => hooks);

const monaco = vi.hoisted(() => ({
  state: { mouseMove: undefined as ((event: { target: { range: unknown } }) => void) | undefined },
}));

vi.mock('@monaco-editor/react', async () => {
  const React = await import('react');
  return {
    loader: { config: vi.fn() },
    DiffEditor: (props: {
      original: string;
      onMount: (editor: unknown) => void;
    }): React.JSX.Element => {
      const { onMount } = props;
      React.useEffect(() => {
        const codeEditor = {
          onMouseMove: (listener: (event: { target: { range: unknown } }) => void) => {
            monaco.state.mouseMove = listener;
            return { dispose: vi.fn() };
          },
        };
        onMount({ getOriginalEditor: () => codeEditor, getModifiedEditor: () => codeEditor });
      }, [onMount]);
      return <div data-testid="monaco-standin">{props.original}</div>;
    },
  };
});
vi.mock('monaco-editor/esm/vs/editor/editor.api', () => ({}));
vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({
  default: class FakeWorker {},
}));

const SHA = `git:${'b'.repeat(40)}`;
const HASH = `sha256:${'a'.repeat(64)}`;
const verdictMutate = vi.fn();
const refetch = vi.fn();

const session = {
  mode: 'claim_vs_code',
  subjectId: 'doc-1',
  baseRev: 4,
  payloadHash: HASH,
  groundTruthSha: SHA,
  claims: [
    {
      claimId: 'c1',
      sentenceIndex: 0,
      text: 'loadUser returns a user',
      badges: [
        { kind: 'symbol_exists', passed: true },
        { kind: 'signature_matches', passed: false },
      ],
      span: { kind: 'lines', startLine: 1, endLine: 3 },
    },
    {
      claimId: 'c2',
      sentenceIndex: 1,
      text: 'saveUser is atomic',
      badges: [{ kind: 'unreferenced_claim', passed: true }],
      span: null,
    },
  ],
};

const codeEvidence: CockpitEvidence = {
  kind: 'code',
  repoSlug: 'app',
  blobSha: 'abc123',
  path: 'src/a.ts',
  language: 'typescript',
  content: 'export function loadUser() {}\n',
};

function renderPage(evidence?: CockpitEvidence): void {
  render(
    <MemoryRouter initialEntries={['/ws/demo/cockpit/s1']}>
      <Routes>
        <Route
          path="/ws/:slug/cockpit/:sessionId"
          element={<VerificationCockpitPage {...(evidence === undefined ? {} : { evidence })} />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  monaco.state.mouseMove = undefined;
  hooks.useCockpitSession.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    data: session,
    refetch,
  });
  hooks.useCockpitVerdict.mockReturnValue({ isPending: false, mutate: verdictMutate });
  hooks.useHoverExplain.mockReturnValue({ isLoading: true, isError: false, data: undefined });
  hooks.useHoverFollowUp.mockReturnValue({ isPending: false, mutate: vi.fn(), data: undefined });
  hooks.useLockHoverPreference.mockReturnValue({ isPending: false, mutate: vi.fn() });
  verdictMutate.mockImplementation((_request: unknown, options: { onSuccess: () => void }) => {
    options.onSuccess();
  });
});

describe('VerificationCockpitPage', () => {
  it('shows the mode, claim badges and the claim list', () => {
    renderPage();
    expect(screen.getByTestId('cockpit-mode')).toHaveTextContent('Claim vs code');
    expect(screen.getByTestId('cockpit-badge-c1-symbol_exists')).toHaveTextContent('symbol exists');
    expect(screen.getByTestId('cockpit-badge-c1-signature_matches')).toHaveAttribute(
      'data-tone',
      'danger',
    );
    expect(screen.getByTestId('cockpit-badge-c2-unreferenced_claim')).toHaveTextContent(
      'unreferenced',
    );
  });

  it('sends the ground-truth SHA and captured revision when v verifies', async () => {
    renderPage();
    await userEvent.keyboard('v');
    expect(verdictMutate).toHaveBeenCalledWith(
      {
        mode: 'claim_vs_code',
        claimId: 'c1',
        verdict: 'verify',
        baseRev: 4,
        payloadHash: HASH,
        groundTruthSha: SHA,
      },
      expect.anything(),
    );
  });

  it('announces the verdict in the live region', async () => {
    renderPage();
    await userEvent.keyboard('v');
    const status = screen.getByTestId('cockpit-status');
    expect(status).toHaveTextContent('Claim c1 verified.');
    expect(status).toHaveAttribute('aria-live', 'polite');
  });

  it('moves between claims with j and k', async () => {
    renderPage();
    await userEvent.keyboard('j');
    expect(screen.getByTestId('cockpit-claim-c2')).toHaveAttribute('data-selected', 'true');
    await userEvent.keyboard('v');
    expect(verdictMutate.mock.calls[0]?.[0]).toMatchObject({ claimId: 'c2' });
    await userEvent.keyboard('k');
    expect(screen.getByTestId('cockpit-claim-c1')).toHaveAttribute('data-selected', 'true');
  });

  it('opens a correction field on d and sends the dispute with its text', async () => {
    renderPage();
    await userEvent.keyboard('d');
    const field = screen.getByTestId('cockpit-correction');
    expect(screen.getByTestId('cockpit-correction-submit')).toBeDisabled();
    await userEvent.type(field, 'It returns a promise');
    await userEvent.click(screen.getByTestId('cockpit-correction-submit'));
    expect(verdictMutate.mock.calls[0]?.[0]).toMatchObject({
      verdict: 'dispute',
      correction: 'It returns a promise',
    });
  });

  it('does not treat keys typed into the correction field as verdicts', async () => {
    renderPage();
    await userEvent.keyboard('d');
    await userEvent.type(screen.getByTestId('cockpit-correction'), 'vf');
    expect(verdictMutate).not.toHaveBeenCalled();
  });

  it('dispatches the fixer on f', async () => {
    renderPage();
    await userEvent.keyboard('f');
    expect(verdictMutate.mock.calls[0]?.[0]).toMatchObject({ verdict: 'dispatch_fixer' });
  });

  it('asks for a reload on a ground_truth_changed conflict and sends no second request', async () => {
    verdictMutate.mockImplementation(
      (_request: unknown, options: { onError: (error: unknown) => void }) => {
        options.onError({ status: 409, code: 'ground_truth_changed', title: 'Changed' });
      },
    );
    renderPage();
    await userEvent.keyboard('v');
    expect(screen.getByTestId('cockpit-status')).toHaveTextContent(
      'The code changed since you looked; reload this claim.',
    );
    expect(verdictMutate).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('shows the hover explainer card over the code pane', async () => {
    renderPage(codeEvidence);
    await screen.findByTestId('monaco-standin');
    await waitFor(() => {
      expect(monaco.state.mouseMove).toBeDefined();
    });
    act(() => {
      monaco.state.mouseMove?.({ target: { range: { startLineNumber: 1, endLineNumber: 1 } } });
    });
    expect(await screen.findByTestId('hover-card')).toBeInTheDocument();
    expect(hooks.useHoverExplain).toHaveBeenLastCalledWith({
      repoSlug: 'app',
      filePath: 'src/a.ts',
      blobSha: 'abc123',
      astNodeRange: { startByte: 0, endByte: 29 },
    });
  });
});

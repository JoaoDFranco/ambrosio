// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the brain bindings card: provenance per value and forced sidecar isolation. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectBrainBindingsCard } from './project-brain-bindings-card';

const useProjectBrains = vi.hoisted(() => vi.fn());
const usePutProjectBrains = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/projects', () => ({ useProjectBrains, usePutProjectBrains }));

const emptyFilter = { repoFilter: [], pathGlobs: [], domainPrefixes: [], catalogFilter: [] };

function brains(mode: string, sidecarAirgap: boolean): Record<string, unknown> {
  return {
    projectSlug: 'demo',
    mode,
    bindings: [
      {
        projectId: 'p1',
        brainId: 'team:platform',
        bindingRole: 'write_team',
        bindingOrder: 0,
        scopeFilter: { ...emptyFilter, repoFilter: ['api'] },
      },
      {
        projectId: 'p1',
        brainId: 'company:acme',
        bindingRole: 'read_only',
        bindingOrder: 1,
        scopeFilter: emptyFilter,
      },
    ],
    envelope: {
      projectId: 'p1',
      projectSlug: 'demo',
      teamRoutingMode: mode,
      allowedReadScopes: ['personal', 'team:platform'],
      readOnlyArchiveScopes: [],
      personalWriteEnabled: true,
      targetTeamBrains: [{ brainId: 'team:platform', bindingRole: 'write_team', ...emptyFilter }],
      classificationCeiling: 'confidential',
      sidecarAirgap,
      envelopeHash: `sha256:${'c'.repeat(64)}`,
    },
  };
}

const mutate = vi.fn();

beforeEach(() => {
  usePutProjectBrains.mockReturnValue({ mutate, isError: false, error: null });
});

afterEach(() => {
  vi.clearAllMocks();
});

function show(data: Record<string, unknown>): void {
  useProjectBrains.mockReturnValue({ data, isLoading: false, isError: false });
  render(<ProjectBrainBindingsCard projectSlug="demo" />);
}

describe('ProjectBrainBindingsCard', () => {
  it('reads the bindings of the given project', () => {
    show(brains('multi_team', false));

    expect(useProjectBrains).toHaveBeenCalledWith('demo');
    expect(screen.getByTestId('project-bindings')).toBeInTheDocument();
  });

  it('lists mounted brains with access badges and scope filters', () => {
    show(brains('multi_team', false));

    const writable = screen.getByTestId('project-binding-team:platform');
    expect(writable).toHaveTextContent('Read and write');
    expect(writable).toHaveTextContent('repo api');
    expect(screen.getByTestId('project-binding-company:acme')).toHaveTextContent('Read only');
  });

  it('labels every effective value as coming from the routing envelope and locks none', async () => {
    const user = userEvent.setup();
    show(brains('multi_team', false));

    await user.click(screen.getByTestId('project-bindings-explain'));

    const drawer = screen.getByTestId('project-bindings-drawer');
    for (const name of ['mode', 'classificationCeiling', 'read:personal', 'sidecarAirgap']) {
      expect(within(drawer).getByTestId(`binding-value-${name}`)).toHaveTextContent(
        'routing envelope',
      );
    }
    expect(within(drawer).queryByText('locked, read-only')).toBeNull();
  });

  it('shows sidecar isolation as forced and refuses to change the mode', () => {
    show(brains('sidecar_isolated', true));

    expect(screen.getByTestId('project-bindings-forced')).toHaveTextContent(
      'sidecar_isolated is forced',
    );
    expect(
      within(screen.getByTestId('project-bindings-mode')).getByRole('combobox'),
    ).toBeDisabled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('does not force isolation for a sidecar_isolated project without the air-gap', () => {
    show(brains('sidecar_isolated', false));

    expect(screen.queryByTestId('project-bindings-forced')).toBeNull();
    expect(
      within(screen.getByTestId('project-bindings-mode')).getByRole('combobox'),
    ).not.toBeDisabled();
  });
});

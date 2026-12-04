// SPDX-License-Identifier: Apache-2.0
import type { AgentResponse } from '@ambrosio/schemas';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentDetail } from './agent-detail';

const hooks = vi.hoisted(() => ({
  useAgent: vi.fn(),
  usePinAgent: vi.fn(),
  usePutPackageFlavour: vi.fn(),
}));

vi.mock('../../api/hooks/blueprints', () => ({
  useAgent: hooks.useAgent,
  usePinAgent: hooks.usePinAgent,
}));
vi.mock('../../api/hooks/packs', () => ({ usePutPackageFlavour: hooks.usePutPackageFlavour }));

const pinMutate = vi.fn();
const flavourMutate = vi.fn();

function agent(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    manifest: {
      apiVersion: 'ambrosio/v1',
      kind: 'AgentPackage',
      metadata: {
        key: 'acme/sample-agent',
        version: '1.2.0',
        description: 'Sample agent for tests.',
        license: 'Apache-2.0',
        source: { kind: 'local' },
        contentHash: `sha256:${'a'.repeat(64)}`,
      },
      spec: {
        blueprint: 'core/reviewer',
        card: {
          whenToUse: ['review'],
          notFor: [],
          inputs: ['ambrosio.review-request@1'],
          outputs: ['ambrosio.review-finding@1'],
          typicalCost: { minutes: 5, cursorUsage: 'low' },
        },
        permissions: { shell: ['git diff'], mcp: [], network: true, scripts: ['setup.sh'] },
        knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1000 },
        compat: { ambrosio: '>=1.0.0' },
      },
    },
    trust: 'trial',
    pinned: false,
    ...overrides,
  };
}

function setup(data: AgentResponse): void {
  hooks.useAgent.mockReturnValue({ data, isLoading: false });
  render(
    <MemoryRouter>
      <AgentDetail agentKey="acme/sample-agent" />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  pinMutate.mockResolvedValue({});
  flavourMutate.mockResolvedValue({ mutatesPackage: false });
  hooks.usePinAgent.mockReturnValue({ mutateAsync: pinMutate, isPending: false });
  hooks.usePutPackageFlavour.mockReturnValue({ mutateAsync: flavourMutate, isPending: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentDetail', () => {
  it('shows the manifest summary with input and output schema ids', () => {
    setup(agent());
    expect(screen.getByTestId('agent-manifest')).toHaveTextContent('Sample agent for tests.');
    expect(screen.getByTestId('agent-inputs')).toHaveTextContent('ambrosio.review-request@1');
    expect(screen.getByTestId('agent-outputs')).toHaveTextContent('ambrosio.review-finding@1');
  });

  it('marks permissions beyond the locked policy cap as denied', () => {
    setup(
      agent({
        permissionDiff: {
          requested: ['shell:git diff', 'network'],
          granted: ['shell:git diff'],
          denied: ['network'],
        },
      }),
    );
    expect(screen.getByTestId('agent-permission-row-network')).toHaveTextContent(
      'denied by locked policy',
    );
    expect(screen.getByTestId('agent-permission-row-shell:git diff')).toHaveTextContent(
      'within the cap',
    );
  });

  it('does not claim a permission is within the cap when no policy check is available', () => {
    setup(agent());
    expect(screen.getByTestId('agent-permission-row-network')).toHaveTextContent(
      'not checked against the locked policy',
    );
    expect(screen.getByTestId('agent-permission-row-network')).not.toHaveTextContent(
      'within the cap',
    );
  });

  it('keeps scripts disabled until the exact version is trusted', () => {
    cleanup();
    setup(agent());
    expect(screen.getByTestId('agent-script-setup.sh')).toHaveTextContent('disabled until trusted');
    cleanup();
    setup(agent({ trust: 'trusted', trustedVersion: '1.1.0' }));
    expect(screen.getByTestId('agent-script-setup.sh')).toHaveTextContent('disabled until trusted');
    cleanup();
    setup(agent({ trust: 'trusted', trustedVersion: '1.2.0' }));
    expect(screen.getByTestId('agent-script-setup.sh')).toHaveTextContent('enabled');
  });

  it('pins the shown version and an available update', async () => {
    const user = userEvent.setup();
    setup(
      agent({
        update: {
          version: '1.3.0',
          diff: [
            'diff --git a/SKILL.md b/SKILL.md',
            '--- a/SKILL.md',
            '+++ b/SKILL.md',
            '@@ -1,1 +1,1 @@',
            '-old line',
            '+new line',
            '',
          ].join('\n'),
        },
      }),
    );
    await user.click(screen.getByTestId('agent-pin'));
    expect(pinMutate).toHaveBeenCalledWith({ key: 'acme/sample-agent', version: '1.2.0' });
    expect(
      within(screen.getByTestId('agent-update-diff')).getByText('new line'),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId('agent-pin-update'));
    expect(pinMutate).toHaveBeenLastCalledWith({ key: 'acme/sample-agent', version: '1.3.0' });
  });

  it('previews a diff before saving the flavour through the overlay route only', async () => {
    const user = userEvent.setup();
    setup(agent());
    expect(screen.getByTestId('agent-flavour-save')).toBeDisabled();
    const text = screen.getByTestId('agent-flavour-text');
    await user.clear(text);
    await user.click(text);
    await user.paste(
      [
        'apiVersion: ambrosio/v2',
        'kind: PackageFlavour',
        'key: acme/sample-agent-flavour',
        'basePackage:',
        '  key: acme/sample-agent',
        '  versionRange: ^1.0.0',
        'tone: direct',
      ].join('\n'),
    );
    await user.click(screen.getByTestId('agent-flavour-preview'));
    expect(await screen.findByTestId('agent-flavour-diff')).toHaveTextContent('tone: direct');
    await user.click(screen.getByTestId('agent-flavour-save'));
    await waitFor(() =>
      expect(flavourMutate).toHaveBeenCalledWith({
        key: 'acme/sample-agent',
        overlay: {
          apiVersion: 'ambrosio/v2',
          kind: 'PackageFlavour',
          key: 'acme/sample-agent-flavour',
          basePackage: { key: 'acme/sample-agent', versionRange: '^1.0.0' },
          tone: 'direct',
        },
      }),
    );
    expect(await screen.findByTestId('agent-flavour-saved')).toHaveTextContent(
      'package files did not change',
    );
  });

  it('shows the server validation message when the overlay is rejected', async () => {
    const user = userEvent.setup();
    flavourMutate.mockRejectedValue(new Error('tone must be one of neutral, warm, direct, witty'));
    setup(agent());
    const text = screen.getByTestId('agent-flavour-text');
    await user.type(text, 'strictness: strict');
    await user.click(screen.getByTestId('agent-flavour-preview'));
    await user.click(screen.getByTestId('agent-flavour-save'));
    expect(await screen.findByTestId('agent-flavour-error')).toHaveTextContent('tone must be');
  });
});

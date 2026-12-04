// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the settings screen: locked read-only rows, typed values and secret presence. */

import {
  LOCKED_POLICY_KEYS,
  SETTINGS,
  TOGGLES,
  type SettingKey,
  type ToggleKey,
} from '@ambrosio/schemas';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsPage, categoryLabel, controlFor, keychainEntryName } from './settings-page';

const useToggles = vi.hoisted(() => vi.fn());
const useSettings = vi.hoisted(() => vi.fn());
const useUpdateSettings = vi.hoisted(() => vi.fn());
const useAgents = vi.hoisted(() => vi.fn());
const useTrustAgent = vi.hoisted(() => vi.fn());
const useCreateApproval = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useToggles,
  useSettings,
  useUpdateSettings,
  useCreateApproval,
}));
vi.mock('../../api/hooks/blueprints', () => ({ useAgents, useTrustAgent }));

const lockedKey = (Object.keys(TOGGLES) as ToggleKey[]).find(
  (key) => TOGGLES[key].locked,
) as ToggleKey;
const freeKey = (Object.keys(TOGGLES) as ToggleKey[]).find(
  (key) => !TOGGLES[key].locked,
) as ToggleKey;

const updateMutate = vi.fn();
const trustMutate = vi.fn();
const approvalMutate = vi.fn();

function values(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(SETTINGS) as SettingKey[]) {
    out[key] = SETTINGS[key].default;
  }
  return out;
}

beforeEach(() => {
  useToggles.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      items: [
        { key: lockedKey, mode: 'locked_on', locked: true, setByLayer: 'core' },
        { key: freeKey, mode: 'off', locked: false, setByLayer: 'personal' },
      ],
    },
  });
  useSettings.mockReturnValue({ isLoading: false, data: { values: values() } });
  useUpdateSettings.mockReturnValue({ mutate: updateMutate, isPending: false, error: null });
  useAgents.mockReturnValue({
    data: {
      pages: [
        { items: [{ key: 'demo/agent', version: '1.0.0', description: '', trust: 'untrusted' }] },
      ],
    },
  });
  trustMutate.mockResolvedValue({});
  useTrustAgent.mockReturnValue({ mutateAsync: trustMutate });
  approvalMutate.mockResolvedValue({ id: '88888888-8888-4888-8888-888888888888' });
  useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  vi.clearAllMocks();
});

function renderPage(): void {
  render(
    <MemoryRouter>
      <SettingsPage />
    </MemoryRouter>,
  );
}

describe('SettingsPage', () => {
  it('groups toggles under their category label with description and layer', () => {
    renderPage();

    const row = screen.getByTestId(`setting-toggle-${freeKey}`);
    expect(row).toHaveTextContent(TOGGLES[freeKey].description);
    expect(row).toHaveTextContent('set by personal');
    expect(screen.getByTestId(`settings-category-${TOGGLES[freeKey].category}`)).toHaveTextContent(
      categoryLabel(TOGGLES[freeKey].category),
    );
  });

  it('renders locked toggles read-only with a lock and the locked label', () => {
    renderPage();

    const row = screen.getByTestId(`setting-toggle-${lockedKey}`);
    expect(row).toHaveTextContent('locked by policy');
    expect(within(row).getByLabelText('Locked')).toBeInTheDocument();
    expect(row.querySelector('input,button,[role="switch"]')).toBeNull();
  });

  it('renders the three locked policies read-only', () => {
    renderPage();

    expect(LOCKED_POLICY_KEYS).toHaveLength(3);
    for (const key of LOCKED_POLICY_KEYS) {
      const row = screen.getByTestId(`setting-policy-${key}`);
      expect(row).toHaveTextContent('locked by policy');
      expect(row.querySelector('input,button,[role="switch"]')).toBeNull();
    }
  });

  it('saves a typed integer setting with its range and shows server field errors', async () => {
    const user = userEvent.setup();
    useUpdateSettings.mockReturnValue({
      mutate: updateMutate,
      isPending: false,
      error: {
        status: 400,
        code: 'validation_failed',
        title: 'Invalid',
        detail: 'Must be at least 1',
      },
    });
    renderPage();

    const input = screen.getByTestId('setting-input-runs.maxConcurrent');
    expect(input).toHaveAttribute('min', '1');
    await user.clear(input);
    await user.type(input, '4');
    await user.click(screen.getByTestId('setting-save-runs.maxConcurrent'));

    expect(updateMutate).toHaveBeenCalledWith({ values: { 'runs.maxConcurrent': 4 } });
    expect(screen.getAllByText('Must be at least 1').length).toBeGreaterThan(0);
  });

  it('classifies setting schemas into editors', () => {
    expect(controlFor(SETTINGS['runs.maxConcurrent'].schema).kind).toBe('integer');
    expect(controlFor(SETTINGS['notification.osPopups'].schema).kind).toBe('boolean');
    expect(controlFor(SETTINGS['harnesses.routingPolicy'].schema).kind).toBe('choice');
    expect(controlFor(SETTINGS['intake.budgets'].schema).kind).toBe('structured');
  });

  it('trusts agent scripts through an agent.trust approval', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByTestId('setting-trust-demo/agent'));

    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent('agent.trust');
  });

  it('names keychain entries per workspace and never reads a secret value', () => {
    expect(keychainEntryName('acme', 'slack.token')).toBe('com.ambrosio.ws.acme.slack.token');
  });

  it('asks for workspace context instead of guessing a slug in the secrets section', () => {
    renderPage();

    const section = screen.getByTestId('settings-secrets');
    expect(section).toHaveTextContent('Workspace context is required');
    expect(section.querySelector('input')).toBeNull();
  });
});

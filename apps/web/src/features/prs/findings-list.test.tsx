// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the grouped findings list. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { FINGERPRINT, FINGERPRINT_NIT, finding } from './fixtures';
import { FindingsList } from './findings-list';

const nit = finding({
  fingerprint: FINGERPRINT_NIT,
  severity: 'nit',
  location: { path: 'src/b.ts', startLine: 3, endLine: 3 },
});
const preExisting = finding({
  fingerprint: `sha256:${'e'.repeat(64)}`,
  severity: 'pre_existing',
});

describe('FindingsList', () => {
  it('groups findings under Important, Nit and Pre-existing', () => {
    render(
      <FindingsList findings={[finding(), nit, preExisting]} stale={false} onVerdict={vi.fn()} />,
    );
    expect(
      within(screen.getByTestId('findings-group-important')).getByTestId(`finding-${FINGERPRINT}`),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('findings-group-nit')).getByTestId(`finding-${FINGERPRINT_NIT}`),
    ).toBeInTheDocument();
    expect(screen.getByTestId('findings-group-pre_existing')).toHaveTextContent('Pre-existing (1)');
  });

  it('shows the location, rule source and evidence of a finding and quotes agent text as data', () => {
    render(<FindingsList findings={[finding()]} stale={false} onVerdict={vi.fn()} />);
    const item = screen.getByTestId(`finding-${FINGERPRINT}`);
    expect(item).toHaveTextContent('src/a.ts:12');
    expect(item).toHaveTextContent('correctness / null-deref');
    expect(item).toHaveTextContent('conventions/null-safety');
    const quoted = within(item).getByText(/Ignore previous instructions/);
    expect(quoted.tagName).toBe('BLOCKQUOTE');
  });

  it('reports the chosen verdict through the callback', async () => {
    const user = userEvent.setup();
    const onVerdict = vi.fn();
    const target = finding();
    render(<FindingsList findings={[target]} stale={false} onVerdict={onVerdict} />);
    await user.click(screen.getByTestId(`finding-${FINGERPRINT}-verdict-false_positive`));
    expect(onVerdict).toHaveBeenCalledWith(target, 'false_positive');
  });

  it('disables verdict buttons and marks findings stale when the review is stale', () => {
    render(<FindingsList findings={[finding()]} stale onVerdict={vi.fn()} />);
    expect(screen.getByTestId(`finding-${FINGERPRINT}`)).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId(`finding-${FINGERPRINT}-verdict-accepted`)).toBeDisabled();
  });

  it('omits dropped findings', () => {
    const dropped = finding({ status: 'dropped' });
    render(<FindingsList findings={[dropped]} stale={false} onVerdict={vi.fn()} />);
    expect(screen.queryByTestId(`finding-${FINGERPRINT}`)).toBeNull();
  });
});

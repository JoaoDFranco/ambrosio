// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs.js';

describe('Tabs', () => {
  it('moves focus and selection between tab triggers with arrow keys', async () => {
    const user = userEvent.setup();

    render(
      <Tabs defaultValue="overview">
        <TabsList testId="project-tabs">
          <TabsTrigger value="overview" testId="tab-overview">
            Overview
          </TabsTrigger>
          <TabsTrigger value="runs" testId="tab-runs">
            Runs
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview">Overview panel</TabsContent>
        <TabsContent value="runs">Runs panel</TabsContent>
      </Tabs>,
    );

    const overview = screen.getByTestId('tab-overview');
    const runs = screen.getByTestId('tab-runs');

    overview.focus();
    await user.keyboard('{ArrowRight}');
    expect(runs).toHaveFocus();
    expect(runs).toHaveAttribute('data-state', 'active');

    await user.keyboard('{ArrowLeft}');
    expect(overview).toHaveFocus();
    expect(overview).toHaveAttribute('data-state', 'active');
  });
});

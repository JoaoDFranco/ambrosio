// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '../fixtures';

type WorkItem = { id: string };
type IntakeRun = { id: string; depth: string; depthReasons: string[] };

test.describe('intake', () => {
  test('shows the depth with its reasons and keeps spec confirmation unavailable before a dossier exists', async ({
    api,
    intake,
    featureWorkspace,
    uniqueSlug,
  }) => {
    const item = (await api.post(featureWorkspace, '/work-items', {
      title: `Synthetic work item ${uniqueSlug('intake')}`,
      description: 'A synthetic item used to open an intake without any tracker content.',
    })) as WorkItem;
    const run = (await api.post(featureWorkspace, `/work-items/${item.id}/intake`, {
      depth: 'deep',
      reason: 'The change touches several modules.',
    })) as IntakeRun;

    await intake.open(featureWorkspace, run.id);

    await expect(intake.depth()).toContainText(/deep/i);
    await expect(intake.depthReasons().first()).toBeVisible();
    await expect(intake.confirmButton()).toBeDisabled();
  });

  test('never lists more than seven questions in one round', async ({
    api,
    intake,
    featureWorkspace,
    uniqueSlug,
  }) => {
    const item = (await api.post(featureWorkspace, '/work-items', {
      title: `Synthetic work item ${uniqueSlug('round')}`,
    })) as WorkItem;
    const run = (await api.post(
      featureWorkspace,
      `/work-items/${item.id}/intake`,
      {},
    )) as IntakeRun;

    await intake.open(featureWorkspace, run.id);

    await expect(intake.root()).toBeVisible();
    expect(await intake.questions().count()).toBeLessThanOrEqual(7);
  });
});

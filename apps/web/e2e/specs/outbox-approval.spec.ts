// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '../fixtures';

test.describe('outbox', () => {
  test('lists queued messages with their destination and scan results, or an empty state', async ({
    outbox,
    featureWorkspace,
  }) => {
    await outbox.open(featureWorkspace);
    await expect(outbox.root()).toBeVisible();
    const rows = outbox.rows();
    const count = await rows.count();
    for (let index = 0; index < count; index += 1) {
      const testId = await rows.nth(index).getAttribute('data-testid');
      const id = (testId ?? '').replace('outbox-row-', '');
      await expect(outbox.destination(id)).toBeVisible();
      await expect(outbox.scan(id)).toBeVisible();
      await expect(outbox.preview(id)).toBeVisible();
    }
  });

  test('never offers a send control for a message that has not been approved', async ({
    outbox,
    featureWorkspace,
  }) => {
    await outbox.open(featureWorkspace);
    await expect(outbox.root()).toBeVisible();
    const rows = outbox.rows();
    const count = await rows.count();
    for (let index = 0; index < count; index += 1) {
      const testId = await rows.nth(index).getAttribute('data-testid');
      const id = (testId ?? '').replace('outbox-row-', '');
      if ((await outbox.approveButton(id).count()) > 0) {
        await expect(outbox.sendButton(id)).toHaveCount(0);
      }
    }
  });
});

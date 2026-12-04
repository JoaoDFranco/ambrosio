// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '../fixtures';

test.describe('pull request inbox', () => {
  test('offers no approve, request-changes or merge control anywhere on the pull request inbox', async ({
    review,
    featureWorkspace,
  }) => {
    await review.openPrs(featureWorkspace);
    await expect(review.prsPage()).toBeVisible();
    await expect(review.forbiddenControls()).toHaveCount(0);
    await expect(review.forbiddenLinks()).toHaveCount(0);
  });
});

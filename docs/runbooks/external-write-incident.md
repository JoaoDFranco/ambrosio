# External write incidents (unknown outcome and mistakes)

## Purpose and when to use

Resolve **unknown-outcome** external operations, partial Jira publishes, mistaken Slack posts, and colleague-review GitHub mistakes—without blind retries or duplicate writes. Retrying an external operation must never duplicate its effect.

Use when the operation log shows `in-flight` after a crash, duplicate risk, a Slack message should not have been sent, or a GitHub review event was wrong.

## Prerequisites

- Ambrosio server running with audit and operation logs reachable (console or API).
- Human operator available to confirm recovery search results before any retry.
- Access to Jira and GitHub for read-only recovery searches; Slack client to delete mistaken posts.

## Steps

### Unknown outcome or possible duplicate

**Never retry blindly.** A Jira operation step stuck in `in-flight` after a crash is the unknown outcome; only recovery search plus human confirmation may proceed.

1. Find the operation in the audit / operation log. Record the **operation id** and **idempotency key**.

```sh
ambrosio outbox list
```

(Use the console Operations or Jira publish log for Jira-specific rows when the CLI list is scoped to outbox.)

2. Run a **recovery search** with read-only tools:

   - **Jira publish:** search for the ticket using the footer marker or fields your publish template adds, keyed by the idempotency key or correlation id from the log.
   - **GitHub write:** locate reviews or comments at the **head SHA** recorded on the operation.

3. **Human confirms** whether the external side already applied the change.

4. If the effect already happened, mark the operation **succeeded** in the console (no resend). If it did not happen, **retry once** with the **same idempotency key** under a **fresh approval** bound to the **same payload hash** (every external write needs its own single-use approval). Do not reuse an consumed approval id.

### Partially done Jira publish

1. Inspect the operation log for the last **succeeded** step.
2. Resume from the **failed step** using the product resume action (Ambrosio never deletes partial Jira state automatically).
3. Do not delete created issues or comments unless you have a separate human-approved rollback outside Ambrosio.

### Mistaken Slack post

1. Open the Outbox entry and copy the **permalink** stored on the sent message.
2. Delete the message **in Slack** using that permalink (Ambrosio does not call `chat.delete` on your behalf by default).
3. Leave the **audit entry** intact; it remains the record that a post occurred and was retracted manually.

### Colleague-review GitHub mistake

1. Confirm only **COMMENT** review events exist for colleague reviews (no APPROVE, REQUEST_CHANGES, or MERGE from Ambrosio).
2. If an incorrect comment was posted, remove or edit it **manually in GitHub**.
3. Ambrosio **never** approves, requests changes on, or merges a pull request on your behalf.

## Expected output

- Recovery search yields a clear yes/no on whether the external system already has the effect.
- Mark-done path closes the operation without a second write.
- Retry path consumes a new approval and completes with the same idempotency key.
- Slack mistaken post is gone in Slack; Outbox still shows send audit with permalink.

## Verification

- Operation status is terminal (`succeeded` or `failed`), not stuck `in-flight`.
- No duplicate Jira entities when searching by idempotency marker.
- Audit log shows approval id and payload hash for any retry.
- Check structured logs under `~/.ambrosio/logs/`—no secret values (redaction).

## Rollback / escape hatch

- If unsure after recovery search, **stop** and leave the operation `in-flight` until a second human confirms; do not retry.
- For bad Jira content already live, use tracker-native edits or a human-approved revert ticket— not automated delete.
- Broader config rollback: [rollback.md](./rollback.md).

## Related

- Safety properties: approval binding, idempotent external operations, no approve or merge, Slack destination binding, comment-only colleague review ([architecture.md](../architecture.md#safety-properties)).
- Other runbooks: [rollback.md](./rollback.md), [secrets.md](./secrets.md).

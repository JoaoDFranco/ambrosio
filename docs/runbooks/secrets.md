# Keychain secrets setup and rotation

## Purpose and when to use

Store and rotate **Jira**, **GitHub**, and **Slack** credentials in the OS keychain through the SecretStore adapter—never in `.env`, the database, packs, prompts, or logs.

Use on first bootstrap, after token expiry (401), or on credential rotation policy.

## Prerequisites

Refer to secrets **only by SecretStore role** (never hard-code keychain service or account strings):

| Role                | Purpose                                                        |
| ------------------- | -------------------------------------------------------------- |
| **Jira token**      | Jira REST API.                                                 |
| **GitHub token**    | `gh` CLI and GitHub gateway; may reuse `gh auth login` output. |
| **Slack bot token** | Outbox `chat.postMessage` with **chat:write** scope only.      |

Background model provider keys and backup encryption keys use separate SecretStore roles.

- Ambrosio SecretStore adapter in `packages/adapters/src/secrets/`.
- macOS (`security`) or Linux (`secret-tool`) available to the adapter.
- Provider accounts able to issue replacement tokens.

## Steps

### First-time setup

1. Complete [bootstrap.md](./bootstrap.md) through `.env` for **local database passwords only**—not provider tokens.

2. **Jira token:** create an API token at your Atlassian account settings. Store it through the SecretStore **`set`** operation for the **Jira token** role (adapter CLI or setup UI when available).

3. **GitHub token:** either authenticate the GitHub CLI and let the gateway reuse it:

```sh
gh auth login
gh auth status
```

or store a fine-grained personal access token via SecretStore for the **GitHub token** role.

4. **Slack bot token:** create a bot token with **chat:write** only. Store via SecretStore for the **Slack bot token** role.

5. On macOS the adapter uses the system keychain; on Linux it uses `secret-tool`. You normally **do not** call those binaries directly—use the adapter so service and account names stay consistent.

### Rotation

1. Issue a **new** token at the provider.
2. Store it with SecretStore **`set`** for the same role (overwrites the prior entry).
3. Restart or reload integrations:

```sh
ambrosio down
ambrosio up
```

4. Run a **read-only** check (Jira lookup, `gh auth status`, Slack outbox dry-run)—confirm success.
5. **Revoke the old token** at the provider.
6. Scan logs under `~/.ambrosio/logs/` and confirm **no secret substrings** appear (adapter redaction).

### Verify rotation without leaking values

- Use `ambrosio status` and integration health on `/health`.
- Never run `echo`, `curl -H "Authorization: Bearer ..."`, or log at debug level with raw tokens.
- SecretValue wrappers stringify to `[REDACTED]`, so secrets never reach prompts, exports, or logs.

## Expected output

- SecretStore **`has`** returns true for each configured role.
- External calls succeed without 401.
- Logs and API errors contain `[REDACTED]` instead of token material.

## Verification

- `GET /api/v2/ws/<slug>/health` shows integration checks passing where configured.
- Grep logs for accidental paste: only `[REDACTED]` matches token-shaped data.
- After rotation, old token revoked at provider returns 401 if used alone.

## Rollback / escape hatch

- If a new token fails, **`set`** the previous working token back (if still valid) or issue another new token—never commit secrets to git.
- Dev-only env fallback (`ambrosio up --dev`) is **not** for production; it logs secret **names** only, never values.

## Related

- ADRs: 0005 (approvals), 0010 (interactive Cursor-only), 0014 (background models).
- Other runbooks: [bootstrap.md](./bootstrap.md), [rollback.md](./rollback.md), [external-write-incident.md](./external-write-incident.md).
- Policy: secrets never in `.env`, DB, packs, prompts, or logs; interactive lanes and the agent gateway never hold LLM API keys; background provider keys only for approved providers.
- Adapter: `packages/adapters/src/secrets/`.

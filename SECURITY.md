# Security

Ambrosio is a **local-first** engineering console. Treat every installation as handling
sensitive engineering data even when it runs on a developer laptop.

## Local binding

- HTTP server listens on **127.0.0.1** only.
- **Host** header is validated to prevent DNS rebinding.
- **CORS** is strict same-origin for browser clients.

## Sessions and CSRF

- Browser sessions use an **HttpOnly**, **SameSite=Strict** cookie.
- CLI clients use a **Bearer** token.
- Mutating API requests must carry the `x-ambrosio-csrf` header; requests without it are rejected.

## Secrets

Secrets (Jira, GitHub, Slack, model provider keys where applicable) are stored in the **OS
keychain** only. They must not appear in the database, packs, logs, prompts, or exports.

## Approvals and external writes

Actions that mutate external systems (Jira, GitHub, Slack, filesystem outside the workspace,
catalogue proposals, confidential exports, SQL execution, and the other approval-gated actions)
require an **approval token** that is:

- Bound to the **exact payload hash** (and destination or head SHA where required)
- **Single-use**
- Valid for **15 minutes** (TTL)

Interactive orchestration steps do not read LLM API keys from configuration exposed to agents.

## Colleague and imported content

Pull requests from colleagues are **untrusted**. Agent configuration from colleague branches is
not executed by default. Restricted content never enters prompts or exports.

Ambrosio does **not** approve, request changes on, or merge pull requests on a user's behalf.

## Reporting vulnerabilities

Report security issues privately through
[GitHub private vulnerability reporting](https://github.com/JoaoDFranco/ambrosio/security/advisories/new).
Do not open a public issue for a vulnerability.

Include the commit, operating system, reproduction steps and the impact you expect. Only the
latest commit on `main` receives fixes until the first tagged release.

Leave internal hostnames, proprietary project keys and personal identifiers out of the report;
use placeholders instead.

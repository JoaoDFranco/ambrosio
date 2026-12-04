# Authoring organisation packs and ticket adapters

Ambrosio core is vendor-neutral. Everything specific to one organisation or one ticket provider
lives in an organisation pack or in a ticket adapter.

## Where vendor names may appear

- **Ticket adapters:** `packages/adapters/src/tickets/<provider>/`. Each provider has its own
  folder holding its HTTP client, query translation, document-format conversion, fixtures and
  tests. Other packages reach providers only through the registry exported from
  `packages/adapters/src/tickets/index.ts`; the package export key is `./tickets`. The
  composition root in `apps/server` wires the registry.
- **Organisation packs:** hostnames, project keys, people, channel names and provider-specific
  vocabulary live only in the organisation's own pack, never in `packs/core/` or
  `packs/oss-starter/`.

Core schemas, ports, MCP tools, CLI commands and UI speak the canonical vocabulary:
`TicketIssue`, `CanonicalTicketQuery` and `iterations` (not provider-specific sprint, query or
document terms).

## Writing an organisation pack

1. Create a pack folder with its own manifest, following [skill-authoring.md](skill-authoring.md)
   for every skill and agent package.
2. Layer organisation content over core keys; locked core keys cannot be overridden.
3. Keep provider terminology in the pack. Reference tickets only through the canonical ticket
   types when a skill needs structured input.
4. Make every package importable into another installation: no absolute paths, no hostnames
   outside the pack, no secrets.

## Writing a ticket-provider adapter

1. Add `packages/adapters/src/tickets/<provider>/` and implement the ticket reader and writer
   ports owned by the application packages.
2. Translate the provider's data to `TicketIssue` and translate a `CanonicalTicketQuery` to the
   provider's query language inside the adapter.
3. Validate every response against a `@ambrosio/schemas` schema before it leaves the adapter.
4. Keep credentials in the OS keychain; external writes need an approval token bound to the exact
   payload hash and are idempotent on retry.
5. Register the adapter in `tickets/index.ts` and add it to the provider parity suite in the same
   folder.

## Guards to run locally

```bash
pnpm check:spdx                 # every source file carries the Apache-2.0 tag in its first lines
pnpm check:spdx --fix           # inserts the tag where it is missing
pnpm check:zero-jira-core       # no ticket-vendor tokens in core paths or in db/migrations
pnpm check:oss-licenses         # production dependencies carry allowlisted licences
pnpm check:oss-licenses --include-dev
```

The zero-vendor guard compares identifier tokens, not substrings: `JiraIssue`, `parseJql` and
`--jira-site` match, while `readFile` and `adfs` do not. There is no allowlist: vendor terms
belong only in the ticket adapters under `packages/adapters/src/tickets/`. Licence exceptions live in
`scripts/oss-license-exceptions.json` and must name an exact package version and a reason.

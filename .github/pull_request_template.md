<!-- Use short bullets; skip filler. -->

## What changed

<!-- Bullet list only. One line per logical change. -->

## How tested

<!-- Bullets: local gates, CI jobs, manual steps. -->

## Risk

<!-- Bullets: what could break; "None significant" if true. -->

## Results

<!-- Bullets. UI PRs: attach screenshot(s) in the GitHub PR UI (not in the repo). -->

## References

<!-- Bullets: docs, ADRs, issues — or "None". -->

## Safety properties touched

<!-- Plain words, for example "approval tokens stay bound to the payload hash". Write "None" if none. -->

## Checklist

- [ ] No stubs; SPIKE markers listed below if any
- [ ] External writes go through approval tokens
- [ ] Forward-only migrations only
- [ ] No organisation-specific identifiers in core
- [ ] Comments, docs, tests and skills are self-contained (`pnpm check:references`)
- [ ] Docs and ADRs updated where behaviour changed
- [ ] Public schema and contract names unchanged

## SPIKE markers (POC-n)

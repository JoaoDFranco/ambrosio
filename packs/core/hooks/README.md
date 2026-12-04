# Cursor fail-closed hooks

Ambrosio installs these Node ESM scripts for a run. They enforce the tool policy of the
current step and append decisions to the hook log. The same policy module also backs the
POSIX PATH shims that the execution cage installs, so the hooks and the shims cannot disagree.

## Run directory

Run files live outside every git worktree, under
`~/.ambrosio/workspaces/<slug>/runs/<runId>/`. The hooks find that directory through the
`AMBROSIO_RUN_DIR` environment variable, which must be an absolute path to an existing
directory that holds a `current-step` file naming the step in progress. The policy is read
from `steps/<stepId>/tool-policy.json` for that step, and decisions go to
`logs/hook-log.jsonl`. When the variable is unset, relative, missing, or the directory has no
valid `current-step`, every tool call is denied with the reason `run directory unavailable`.

The `--root <path>` argument is the worktree path; the hooks use it only to turn relative
tool paths into paths under the worktree.

## Policy file

The policy matches the ToolPolicy shape: version `1`, `runId`, `stepId`, `shell.allow`
and `shell.deny`, `mcp.allow` as exact `{server, tool}` pairs (no wildcards), `network`,
`writeRoots`, and `forbiddenFlags`. A missing or invalid policy file makes before-hooks
deny.

**Default chosen:** `git commit` is denied unless `shell.allow` contains an entry whose
token prefix is `git commit`. A broad `git` allow entry does not unlock commits.

## Hook log

Each line is JSON with `{ at, hook, decision, reason, subject, policyHash }`. Subjects
are redacted; secret matches become `[REDACTED]`.

Before-hooks use `decision` `allow` or `deny`. After file edit uses `recorded`,
`violation`, or `unparsable_payload`.

## Fail-closed rules

Before shell, before MCP, and before submit prompt:

- Deny on parse errors, timeouts, exceptions, policy load failures, secret matches, and log
  append failures.
- Log every deny, including parse errors (the parser reason), timeouts (`timeout`) and
  exceptions (`exception`), with the subject `[REDACTED]`. These lines are best effort: when
  the append itself fails the decision is still deny.
- Never emit `ask` and never default to allow.
- Each script reads the hook payload from its standard input and gives up after 5000 ms.

Shell commands are split on whitespace before matching. A quote character is allowed only
when it wraps a whole token, so a quoted argument that contains a space (`rg "foo bar"`,
`git log --format="%h %s"`) is denied as `shell_metacharacter` even when allowlisted.
Rewrite such commands without spaces inside quotes.

MCP calls on servers whose name contains `slack`, `github`, `ticket` or `issues`, on servers
named `gh`, and on every server listed in the policy's `writeServers` are denied as `external_write_denied` when the tool name contains a write verb such
as create, update, send, push, submit, schedule, merge, close or run, even when the pair is
allowlisted. `request` counts as a write verb only when it leads the tool name.

On those servers, a tool is read-only only when its name includes a read verb (describe,
fetch, find, get, list, lookup, query, read, search, show, view) and no write verb. Names
without a read verb (for example `userInfo` or `link_to_epic`) are denied even when
allowlisted.

## Hook configuration template

`hooks.template.json` registers each script with `--root {{worktree}}`; the run directory comes from the environment. The `failClosed`
and `timeout` fields on the before-hooks are not yet confirmed against Cursor's hooks.json
format, and the unit of `timeout` (milliseconds or seconds) is unknown. The scripts enforce
their own 5000 ms limit regardless.

```text
# SPIKE(POC-11): confirm Cursor honours failClosed and the timeout unit in hooks.json
```

After file edit never blocks the edit and never throws.

Session start injects only the allowlisted run summary from `context/<stepId>/run-context.json` in the run directory
(`stepId`, `contextPackPath`, `outputs[{path, schema}]`) plus `runId` and `stepId` from
the policy. It never injects allow/deny lists or secrets.

Stop hooks are not used for gates.

## Policy fields

`writeServers` is an optional list of lower-case server name fragments. An organisation pack
lists its ticket-system and wiki server names there so no write server is guarded by the
allowlist alone; the generic names `slack`, `github`, `ticket` and `issues` are always guarded.

## Argument-vector decisions

`decideArgv(policy, argv)` applies every deny rule of `decideShell` to separate argument tokens
without joining and re-parsing them, so quotes, parentheses and spaces inside one token cannot
change the decision. It skips the global options of `git` and `gh` before it matches the
subcommand, refuses `git -c` keys outside a short allowlist, and, given a path context, checks
the paths a writing command touches against the step's write roots and the sealed run files.
`resolveArgPath(arg, { cwd, home })` is the shared path resolver.

## Tests

```bash
pnpm vitest run --project packs-core
```

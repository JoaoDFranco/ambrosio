# Sandboxed colleague-PR execution

Execution of colleague PR code is opt-in for each review through the `review.others.execute` toggle, whose default is off. It is never the default and can never be enabled for a PR from outside the organisation. Static review remains the normal path. The sandbox is intended to be called only by the colleague-review adapter; it is not a general-purpose execution service.

Build the image with `docker compose --profile build-only build sandbox-image`. Invoke `run-sandboxed.sh` with an absolute checkout path inside `AMBROSIO_HOME`, followed by a command and its separate arguments. The runner rejects missing, relative, non-directory, or out-of-root checkouts; an empty command; and unavailable required tools. It passes the command as an argument array and never evaluates it through a shell string. GNU coreutils `timeout` is required for the wall-clock limit.

Isolation controls:

- `--network none`: the PR process has no network access.
- `--read-only` and a read-only `/work` bind mount: the container root and PR checkout cannot be modified.
- `--cap-drop ALL` and `--security-opt no-new-privileges`: remove Linux capabilities and prevent privilege escalation.
- Numeric non-root `--user`: run as UID/GID 10001 by default.
- `--pids-limit`, `--memory`, and `--cpus`: cap processes and resource use; values are environment-overridable.
- A size-capped `--tmpfs /tmp` with `noexec`, `nosuid`, and `nodev`: provide limited scratch space without executable files or device nodes.
- `timeout`: terminate runs exceeding `AMBROSIO_SANDBOX_TIMEOUT_SECONDS`.
- `--rm`: remove the throwaway container after execution.

The runner supplies no host environment variables, tokens, credentials, Docker socket, home directory, SSH directory, or keychain mounts. The image contains no credentials or package-registry configuration. The container gets only its image defaults, the requested command, the read-only checkout, and the bounded temporary filesystem.

# Quickstart

This guide starts Ambrosio on macOS or Linux with the demo workspaces. It needs no paid key, no
account and no organisation setup. Every service binds to `127.0.0.1` only.

## Prerequisites

- Node.js 22.12 or newer.
- pnpm 10.11.0 (use Corepack to get it).
- Git.
- Docker Desktop or Docker Engine. The database runs in a container.

## Steps

1. Clone the repository and open it.

```sh
git clone https://github.com/JoaoDFranco/ambrosio.git
cd ambrosio
```

2. Install pnpm with Corepack and install the dependencies.

```sh
corepack enable
corepack prepare pnpm@10.11.0 --activate
pnpm install --frozen-lockfile
```

3. Create the local environment file. It holds database settings only. Change the two example
   passwords.

```sh
cp .env.example .env
```

4. Build the command-line tool.

```sh
pnpm build
```

5. Start the database, run the migrations and start the server with the demo workspaces.

```sh
pnpm --filter @ambrosio/cli exec ambrosio up --oss-demo
```

6. Open the console in your browser. The address is on `127.0.0.1`.

```sh
pnpm --filter @ambrosio/cli exec ambrosio open --workspace ws-oss-feature
```

7. Use the second demo workspace `ws-oss-study` to see a study book.

```sh
pnpm --filter @ambrosio/cli exec ambrosio open --workspace ws-oss-study
```

8. Stop everything when you finish.

```sh
pnpm --filter @ambrosio/cli exec ambrosio down
```

## Starter pack

The `packs/oss-starter/` folder holds the starter pack. It uses `local_md` as the default ticket
tracker, so tickets are Markdown files on your disk. It also has a locked starter BrainLift and a
study book. You can add `github-issues`, `linear` or `trello` as a tracker later.

## Optional: local models with Ollama

1. Install Ollama from <https://ollama.com/download>.
2. Start it.

```sh
ollama serve
```

3. Pull a model of a family that the starter pack lists, for example `llama`. Check the model
   license before you use it.

```sh
ollama pull llama3.2
```

The pack names a model family only. It never includes model weights.

## Optional: opencode

1. Install opencode from <https://opencode.ai>.
2. Check that the command is on your path.

```sh
opencode --version
```

The starter pack uses `opencode` as its default agent harness.

## Optional: VS Code companion

1. Open the `apps/vscode-ext` folder in VS Code.
2. Build the extension and start it in an Extension Development Host.

```sh
pnpm --filter @ambrosio/vscode-ext build
```

3. Run the command `Ambrosio: Connect` from the command palette.

## Next steps

- Read [architecture.md](architecture.md) for the system layout.
- Read [pack-and-adapter-authoring.md](pack-and-adapter-authoring.md) to write your own pack.
- Read [runbooks/bootstrap.md](runbooks/bootstrap.md) for a full setup with credentials.

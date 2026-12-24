# The gate

One command runs each check of Foreman:

```bash
volta run --node 24.11.1 pnpm gate     # or: pnpm gate, when Node 24 is the default
```

CI (`.github/workflows/ci.yml`) runs `pnpm gate` and no other check, so a green local gate is a
green CI. Before the gate, CI only installs: Node 24.11.1, pnpm, Ruby 3.3, Python 3.11, the gems of `ruby/foreman-harness` and `ruby/foreman-rails`
(`bundle install --gemfile …`), `python/foreman-fastapi` with its `test` extra (`pip install -e`)
and the npm packages. `scripts/gate.test.mjs` checks that CI runs no
other check, and that this file lists each step.

The gate needs no network, no Docker and no keys. Tests use recorded fixtures, `FakeProvider`,
fakes and in-process stores. Tests that need a live service are in the opt-in scripts at the
end of this file.

## Before the first run

1. Use Node 24. The gate stops at once on an older Node.
2. Run `bundle install --gemfile ruby/foreman-harness/Gemfile`,
   `bundle install --gemfile ruby/foreman-rails/Gemfile` and
   `python3 -m pip install -e 'python/foreman-fastapi[test]'`.
3. Run `pnpm install`.
4. Run `pnpm preflight`. It reports Node, pnpm, Ruby, Python, Chrome and Docker, and fails when
   a required tool is missing.

The Ember tests and the guide tests run in headless Chrome (`testem.cjs`). `CHROME_BIN` names a
Chrome or Chromium. With no `CHROME_BIN`, the tests use a Playwright Chromium in
`/opt/pw-browsers` when there is one.

## The steps

The gate runs the steps in this order and stops at the first step that fails. At the end, it
shows a summary with `pass` or `FAIL` for each step.

| Step          | Command             | What it checks                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`      | `pnpm format:check` | Prettier, on all files that `.prettierignore` does not exclude.                                                                                                                                                                                                                                                                                                                                               |
| `build`       | `pnpm build`        | Each package builds, in dependency order: `tsc --build` writes the declarations, `tsup` writes the JavaScript.                                                                                                                                                                                                                                                                                                |
| `lint`        | `pnpm lint`         | ESLint, with type information for the packages and the Ember rules for `.gts`.                                                                                                                                                                                                                                                                                                                                |
| `typecheck`   | `pnpm typecheck`    | `tsc --build`, the tools project (tests and configs), and `ember-tsc` in `test-app` and `docs-app`.                                                                                                                                                                                                                                                                                                           |
| `unit`        | `pnpm test`         | Vitest (`packages/*/tests`), with the Switchyard model tests of the machines, the script tests (`scripts/*.test.mjs`), and the copy engine and registry tests of the CLI (`packages/cli/tests/*.test.mjs`).                                                                                                                                                                                                   |
| `ember`       | `pnpm test:ember`   | The render tests and the Jig story tests of `test-app`, in Chrome. Each story runs its play function and an axe audit in the light and the dark theme.                                                                                                                                                                                                                                                        |
| `guide`       | `pnpm test:guide`   | The guide tests of `docs-app`, in Chrome: each page renders and passes an axe audit.                                                                                                                                                                                                                                                                                                                          |
| `ruby`        | `pnpm test:ruby`    | The Ruby reader and runner of the conformance suite (`packages/conformance/ruby`), and the specs of `foreman-harness` and `foreman-rails`.                                                                                                                                                                                                                                                                    |
| `python`      | `pnpm test:python`  | The Python reader and runner of the conformance suite (`packages/conformance/python`), and the tests of `foreman-fastapi`.                                                                                                                                                                                                                                                                                    |
| `conformance` | `pnpm conformance`  | The conformance suite (`packages/conformance/suite`): each case is an operation of the OpenAPI document, `parseEvent` passes the event fixtures, the matcher fixture, and each case passes against the Node server in process (`node-server.suite.test.ts`), the Rails engine (`ruby/foreman-rails/conformance`) and the FastAPI app (`python/foreman-fastapi/conformance`), in process, on SQLite in memory. |

To run the gate from one step to the end, use `--from`:

```bash
pnpm gate --from ember
```

## Opt-in live tests

The gate does not run these scripts. Each one needs a live service, the network, Docker or a
key.

| Script                          | What it needs                                                      | What it does                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:live:conformance`    | A Foreman server that is running                                   | Runs the conformance cases against the server: `pnpm test:live:conformance http://localhost:4000` (or `FOREMAN_CONFORMANCE_URL`). |
| `pnpm test:live:store-sql`      | A Postgres server and `FOREMAN_PG_URL`                             | Runs the skill store contract suite on real Postgres, then drops its tables.                                                      |
| `pnpm test:live:memory`         | A Postgres server with the pgvector extension and `FOREMAN_PG_URL` | Runs the memory store contract suite on real pgvector.                                                                            |
| `pnpm test:live:ag-ui`          | An AG-UI agent and `AG_UI_URL`                                     | Runs the AG-UI adapter against the agent.                                                                                         |
| `pnpm test:live:a2a`            | An A2A agent and `A2A_URL`                                         | Runs the A2A adapter against the agent.                                                                                           |
| `pnpm test:live:agent-sdk`      | `FOREMAN_LIVE_CLAUDE=1` and a Claude login                         | Runs the Claude Agent SDK adapter against the real Claude. It costs tokens.                                                       |
| `pnpm test:live:acp`            | A CLI agent that speaks ACP, in `ACP_COMMAND`                      | Runs the ACP adapter against the CLI agent.                                                                                       |
| `pnpm test:live:voice`          | `DEEPGRAM_API_KEY`                                                 | Runs Deepgram live speech to text.                                                                                                |
| `pnpm test:live:voice-realtime` | `OPENAI_API_KEY`                                                   | Runs OpenAI Realtime over the WebSocket in Node. The WebRTC path needs a browser.                                                 |
| `pnpm test:live:voice-local`    | The network, one time                                              | Downloads a Whisper model and runs the transformers.js loader.                                                                    |

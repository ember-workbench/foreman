# @foreman-ts/cli

The `foreman` CLI. It registers and manages tools, rules, skills, agents, providers, MCP servers,
hooks and liveries on a Foreman server, chats with an agent in the terminal, runs evals, runs a local
dev server, and runs a tool bridge on a developer machine. It also copies the source of the Ember
components into your app, as the `add` command of shadcn/ui does. It is also a plugin for the
`workbench` CLI.

```bash
npm install --global @foreman-ts/cli
```

## Copy the source of the components

`foreman add` copies the source of a Foreman Ember component into your app. `foreman list`
shows the components. These two commands do not use a server. They are not the registry
commands `foreman <kind> add` and `foreman <kind> list`.

```bash
npx @foreman-ts/cli add chat
npx @foreman-ts/cli list
```

Use `npx @foreman-ts/cli`, or `foreman` when the CLI is installed. Do not use `npx foreman`:
the npm package `foreman` is a different tool.

`add chat` writes the Chat into `app/foreman/`. It also writes the parts that the Chat uses
(Thread, Turn, Composer, TurnBar, AgentPicker, SkillsPanel, ToolCall, Approval, Presence,
Markdown), the `ChatSession` and each file that they import. Then it installs the npm packages
that the copies import, for example `@ember-joinery/ember` and `@foreman-ts/protocol`. You own
the copies. Change them as necessary.

The components are `chat`, `thread`, `turn`, `composer`, `turn-bar`, `agent-picker`,
`skills-panel`, `tool-call`, `approval`, `presence`, `markdown`, `voice-button`,
`speech-indicator`, `livery`, `launcher` and `inspector`. `styles` is the style sheet of the
chat, `chat/chat.css`: copy it, and import it once in your app.

- The copies are TypeScript (`.gts` and `.ts`). Your app needs TypeScript and
  `@babel/plugin-transform-typescript`.
- A copy of the Chat has its own `ChatSession` (`chat/session.ts`). Make the session from your
  copy. The connections `ForemanFeed` and `LocalConnection` stay in `@foreman-ts/ember`, and
  they work with your copy.
- A copy of the inspector imports the types of `@foreman-ts/ember`. To use it with your copy of
  the Chat, change those imports to your copy.
- The harnesses of `@foreman-ts/test-support` find your copies, because the copies keep the
  `data-test` attributes.

| Option          | Short | What it does                                                                      |
| --------------- | ----- | --------------------------------------------------------------------------------- |
| `--yes`         | `-y`  | Do not ask. Files that you changed stay as they are.                              |
| `--overwrite`   | `-o`  | Overwrite the files that exist                                                    |
| `--cwd <cwd>`   | `-c`  | The folder of your app (default: the current folder)                              |
| `--all`         | `-a`  | Add all the components                                                            |
| `--path <path>` | `-p`  | The folder of the copies (default: the path in `foreman.json`, or `app/foreman`)  |
| `--silent`      | `-s`  | Show no output                                                                    |
| `--dry-run`     |       | Show the changes, and write nothing                                               |
| `--diff [path]` |       | Show the diffs: the first five changed files, or the named file. Writes nothing   |
| `--view [path]` |       | Show the files of this version: the first five, or the named file. Writes nothing |

The first `add` writes `foreman.json`: the path of the copies, and a hash of each file that it
wrote. Later commands read it. Commit it with the copies. Run `add` again with the version that
you want. A copy that you did not change gets the new version. The CLI never overwrites a copy
that you changed without a question:

```bash
npx @foreman-ts/cli@latest add chat --dry-run             # the files that change
npx @foreman-ts/cli@latest add chat --diff session.ts     # the change to one file
npx @foreman-ts/cli@latest add chat --overwrite           # use the new version
```

The guide page [Copy the source](https://ember-workbench.dev/foreman/guide/getting-started/copy.md)
has the details.

## The server and the token

The other commands talk to a Foreman server over the JSON:API. Give the server and the token as
flags or in the environment. The flags come first.

| Flag             | Environment     | Default                 |
| ---------------- | --------------- | ----------------------- |
| `--server <url>` | `FOREMAN_URL`   | `http://localhost:4000` |
| `--token <tok>`  | `FOREMAN_TOKEN` | none                    |

## The registry

Each kind has `add`, `list`, `show` and `remove` (`foreman <kind> add`, not `foreman add`): `tool`, `rule`, `skill`, `agent`, `provider`,
`mcp`, `hook` and `livery`.

```bash
foreman tool add read_file --execution bridge --approval auto --input-schema @schema.json
foreman provider add anthropic --kind anthropic --credential-ref vault:anthropic
foreman agent add Helper --kind loop --model claude-sonnet-4-5 --provider anthropic --tools read_file
foreman skill add --file skills/release-notes/SKILL.md
foreman livery add --file livery.yaml
foreman tool list
foreman agent show Helper --yaml
foreman rule remove style
```

The flags of `add` come from the protocol: `foreman <kind> add --help` shows them. `@<path>`
reads a value from a file. A relationship takes a name or an id.

## Apply a config file

`foreman apply -f foreman.config.ts` registers many resources from one file. A second run with
the same file changes nothing. The file can be `.ts`, `.js`, `.mjs`, `.json`, `.yaml` or `.yml`.

```ts
import type { ForemanConfig } from '@foreman-ts/cli'

export default {
  providers: [{ name: 'local', kind: 'ollama', baseUrl: 'http://localhost:11434' }],
  tools: [{ name: 'read_file', execution: 'bridge', approval: 'auto' }],
  skills: [{ file: 'skills/release-notes/SKILL.md' }],
  agents: [
    { name: 'Helper', kind: 'loop', model: 'llama3', provider: 'local', tools: ['read_file'] },
  ],
} satisfies ForemanConfig
```

Node 24 loads a `.ts` file with its own type stripping. Use `import type` for an import of
`@foreman-ts/cli`.

## Chat

```bash
foreman whoami                     # the id of the user of the token
foreman chat --agent Helper
foreman chat --agent Helper,Critic --message "Review the release notes."
```

On a terminal, the chat is an Ink UI. It streams the agent turn, and shows the thinking text,
each tool call and its state, and the members of the session.

| Key      | What it does                        |
| -------- | ----------------------------------- |
| Enter    | Sends the message.                  |
| Esc      | Stops the current turn.             |
| `y`, `n` | Approves or denies the tool call.   |
| `/exit`  | Ends the chat. Ctrl+C also ends it. |

With `--message`, or with a stdin that is not a terminal, the chat writes plain lines. Ctrl+C
then stops the current turn. `--agent a,b` sends a multi-agent turn; a stop ends its queue.
The user of each user turn is `--user`, then `FOREMAN_USER`, then `foreman whoami`. The chat
connects again after a network drop.

## Evals

```js
// evals.mjs
import { AnthropicProvider } from '@foreman-ts/provider-anthropic'

export default {
  provider: new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY }),
  model: 'claude-sonnet-4-5',
  cases: [
    { name: 'greets', input: 'Say hello.', checks: [{ type: 'textContains', text: 'Hello' }] },
  ],
}
```

```bash
foreman eval evals.mjs
```

The default export is the config of `runEval` of `@foreman-ts/evals`, or a function that gives
it. The exit code is 1 when a check fails.

## The dev server

```bash
foreman dev --port 4000 -f foreman.config.ts
```

The dev server keeps the resources in memory and accepts one token (`--token`, then
`FOREMAN_TOKEN`, then `dev`). With no module, an echo agent answers each turn. `--module
<path>` gives more server options, for example a real agent:

```js
// foreman.server.mjs
import { loopAgents } from '@foreman-ts/server'
import { AnthropicProvider } from '@foreman-ts/provider-anthropic'

export default {
  agents: loopAgents({ createProvider: ({ secret }) => new AnthropicProvider({ apiKey: secret }) }),
}
```

## The tool bridge

A tool with `execution: 'bridge'` runs on the machine of the developer. The bridge connects out
to the server, gets each call, runs it, and sends the result.

```js
// tools.mjs
import { readFile } from 'node:fs/promises'

export default {
  tools: {
    read_file: {
      description: 'Reads a file on the machine of the developer.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: ({ path }) => readFile(path, 'utf8'),
    },
  },
}
```

```bash
foreman bridge --module tools.mjs --register
```

## In code

`runCli(argv, io)` runs one command line and gives the exit code. `io` can hold `fetch`,
`stdout`, `stderr`, `stdin`, `env`, `cwd` and `interrupt`, so a test can run the CLI in
process.
`@foreman-ts/cli/workbench` is the plugin for the `workbench` CLI (ADR 0058).
`workbench foreman add chat` copies the Chat, as `foreman add chat` does.

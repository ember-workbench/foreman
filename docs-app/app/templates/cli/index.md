# The CLI

`@foreman-ts/cli` is the `foreman` binary. It registers and manages the resources of the
registry, applies a config file, chats with an agent in the terminal, runs evals, runs a local
dev server, and runs a tool bridge on a developer machine. It also copies the source of the Ember
components into your app. It is also a plugin of the `workbench` CLI.

```bash
npm install --global @foreman-ts/cli
```

## The server and the token

| Flag             | Environment     | Default                 |
| ---------------- | --------------- | ----------------------- |
| `--server <url>` | `FOREMAN_URL`   | `http://localhost:4000` |
| `--token <tok>`  | `FOREMAN_TOKEN` | none                    |

The flags come first.

## The registry

Each kind has `add`, `list`, `show` and `remove`: `tool`, `rule`, `skill`, `agent`, `provider`,
`mcp`, `hook` and `livery`. The kind comes first: `foreman tool add`, not `foreman add`.

```bash
foreman provider add anthropic --kind anthropic --credential-ref vault:anthropic
foreman tool add read_file --execution bridge --approval auto --input-schema @schema.json
foreman agent add Helper --kind loop --model claude-sonnet-4-5 --provider anthropic --tools read_file
foreman skill add --file skills/release-notes/SKILL.md
foreman tool list
foreman agent show Helper --yaml
foreman rule remove style
```

The flags of `add` come from the protocol: `foreman <kind> add --help` shows them. `@<path>`
reads a value from a file. A relationship takes a name or an id.

## Copy the source of the components

`foreman add` and `foreman list`, with no kind, do not use a server. `foreman add` copies the
source of an Ember component into your app, as the `add` command of shadcn/ui does.
`foreman list` shows the components.

```bash
foreman list
foreman add chat
foreman add composer --dry-run
foreman add --help
```

[Copy the source](../getting-started/copy.md) has the components, the options and the update
steps.

## Apply a config file

`foreman apply -f foreman.config.ts` registers many resources from one file. The file can be
`.ts`, `.js`, `.mjs`, `.json`, `.yaml` or `.yml`.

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

A resource is the same resource when it has the same kind and name. Apply creates, updates, or
does not touch each one. It does not delete resources that the file does not have. A second run
with the same file changes nothing.

## Chat

```bash
foreman whoami
foreman chat --agent Helper
foreman chat --agent Helper,Critic --message "Review the release notes."
```

`foreman whoami` writes the id of the user of the token. The chat uses that id for each user
turn, so a token is enough to chat.

| Flag                   | What it does                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `-a, --agent <names>`  | The agent, by name or id. `a,b` sends a multi-agent turn. Default: the only agent.                    |
| `-u, --user <id>`      | The user. Default: `FOREMAN_USER`, then `foreman whoami`. Use it for a server with no `whoami` route. |
| `-s, --session <id>`   | Continue this session. Default: a new session.                                                        |
| `--title <title>`      | The title of a new session.                                                                           |
| `-m, --message <text>` | Send one message, wait for the turn, and stop.                                                        |

On a terminal, the chat is an Ink UI. It streams the agent turn, and shows the thinking text,
each tool call and its state, and the members of the session.

| Key      | What it does                        |
| -------- | ----------------------------------- |
| Enter    | Sends the message.                  |
| Esc      | Stops the current turn.             |
| `y`, `n` | Approves or denies the tool call.   |
| `/exit`  | Ends the chat. Ctrl+C also ends it. |

With `--message`, or with a stdin that is not a terminal, the chat writes plain lines, so
scripts and pipes get the same output. Ctrl+C then stops the current turn. A stop of a
multi-agent turn also ends its queue.

The chat and the bridge get the events over Dovetail on the SSE transport. After a network
drop, the link connects again and joins each room again from its last cursor. So the events of
the drop come after the reconnect. The link sends a ping each 30 seconds.

## Evals

```bash
foreman eval evals.mjs
```

The default export of the module is the config of
[`runEval`](../features/observability.md), or a function that gives it. The config holds
provider objects, so the module is JavaScript. The command writes the report. The exit code is
1 when a check fails.

## The dev server

```bash
foreman dev --port 4000 -f foreman.config.ts --module foreman.server.mjs
```

The dev server keeps the resources in memory and accepts one token (`--token`, then
`FOREMAN_TOKEN`, then `dev`). With no module, an echo agent answers each turn. The module gives
more options of the server, for example `agents`.

## The tool bridge

```bash
foreman bridge --module tools.mjs --register
```

A tool with `execution: 'bridge'` runs on the machine of the developer. See
[tool execution](../features/tool-execution.md).

## In code

`runCli(argv, io)` runs one command line and gives the exit code. `io` can hold `fetch`,
`stdout`, `stderr`, `stdin`, `env` and `cwd`, so a test can run the CLI in process.

## The workbench plugin

`@foreman-ts/cli/workbench` is the plugin of the `workbench` CLI (contract version 1):
`workbench foreman <command>` runs a `foreman` command. The plugin gives the version of the
package from its `package.json`, and lists each command, `eval`, `whoami`, `add` and `list`
included.

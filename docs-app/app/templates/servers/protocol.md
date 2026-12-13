# The protocol

The Node server, the Rails engine, the FastAPI package and the clients use one protocol. The
source is `@foreman-ts/protocol`. The full text, with each field, route and error code, is
[docs/protocol.md](https://github.com/ember-workbench/foreman/blob/main/docs/protocol.md).

## Two channels

- **HTTP.** JSON:API resources under `/foreman`, with the media type
  `application/vnd.api+json`. `openapiDocument()` gives the OpenAPI 3.1 document.
- **Dovetail.** The session events, in the room `session:<id>`.

## The resources

`session`, `turn`, `message`, `tool-call`, `tool`, `rule`, `skill`, `agent`, `provider`,
`mcp-server`, `hook`, `livery`, `approval`, `budget` and `attachment`. Some attributes are
read-only: only the server sets them, and a create or an update that sets one gets 422.

Each relationship in an answer has `links.related`: `/foreman/<plural>/{id}/<relationship>`. A
`GET` of that path gives the related resource, or the list of a to-many relationship. WarpDrive
in links mode needs these links.

A list takes `filter[<relationship>]=<id>`. The Rails and FastAPI servers also take
`page[size]` (1 to 1000) and `page[after]`, and then give `links.next` when more records exist.

## The additions of wave 7

| Addition         | What it is                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| Stop             | `POST /foreman/turns/{id}/stop` cancels the turn and its running tool calls.                     |
| Whoami           | `GET /foreman/whoami` gives the principal of the token.                                          |
| Attachments      | The `attachment` resource. `/foreman/attachments/{id}/content` takes and gives its bytes.        |
| Skill toggles    | `session.skills`: `enabled` and `disabled` skill names for one session.                          |
| Multi-agent turn | `POST /foreman/turns` with the relationship `agents` and `mode`. The server makes one turn each. |
| Message parts    | `tool-result` (`toolCall`, `result`, `error`) and `thinking` (`text`, `signature`).              |
| Totals and times | `session.usage`, `session.costUsd`, `turn.startedAt` and `turn.endedAt`.                         |
| Errors           | `session-busy` (409) and `budget-exceeded` (429).                                                |
| Resume           | The session event `tool.resume` after an approval answer.                                        |

The new attributes are optional, so a server and a client of version 1 that do not know them
still work.

## The session events

Each event has `v` (1), `session`, `seq` and `at`, and a `type`:

| Type           | Sender | What it is                                          |
| -------------- | ------ | --------------------------------------------------- |
| `token.delta`  | server | Text that the model streams into a message.         |
| `machine`      | server | An event of the session, turn or tool-call machine. |
| `tool.call`    | server | The server asks a client to run a tool.             |
| `tool.result`  | client | The result of a client tool.                        |
| `tool.resume`  | server | An approval answer resumes a tool call.             |
| `presence`     | server | The members and the holder of the turn.             |
| `notification` | server | `run-done`, `approval-needed` or `error`.           |
| `error`        | server | An error of the stream.                             |

`parseEvent(input, { from })` is the trust boundary. Each server, client and transport calls it
on each event that arrives. `restoreMachine(name, snapshot)` of `@foreman-ts/machines` makes a
machine again from its snapshot after a restart.

## Versions and errors

A client sends the versions that it supports in `Foreman-Version`. `GET /foreman/version` gives
`{ "versions": [1] }` and needs no token. Each error is a JSON:API error document with a
`code`.

## The conformance suite

`@foreman-ts/conformance` has the cases as JSON files: HTTP requests with matchers. The Node,
Ruby and Python runners read the same files. Run them against your server:

```bash
pnpm test:live:conformance http://localhost:4000
```

The server under test accepts the token `conformance`, refuses `conformance-invalid`, and gives
429 to each request with the token `conformance-limited`. It runs each agent with
`config.conformance` as a script (`wait`, `reply` or `ask`). The three servers of this
repository pass each case.

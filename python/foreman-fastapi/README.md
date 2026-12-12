# foreman-fastapi

The FastAPI package of [Foreman](https://ember-workbench.dev/foreman/): the JSON:API of the protocol
on SQLAlchemy, the session events over SSE and WebSocket through Dovetail, and a policy hook.
Install it with `pip install foreman-fastapi`. It needs Python 3.11 or later.

```python
from fastapi import FastAPI
from sqlalchemy import create_engine

from foreman_fastapi import Foreman
from foreman_fastapi.sql_store import SqlStore

store = SqlStore(create_engine("postgresql+psycopg://localhost/app"))
store.create_tables()

foreman = Foreman(
    authenticate=lambda token: users.get(token),  # the principal, or None
    authorize=lambda principal, action, resource: True,  # the policy hook
    store=store,
)
app = FastAPI()
app.include_router(foreman.router)
```

The router has the HTTP API under `/foreman` and the Dovetail routes under
`/foreman/dovetail`: `ws` (WebSocket), `sse` with `POST sse/{connection}`, and
`notifications` with `POST notifications/read-all`.

| Hook           |                                                                             |
| -------------- | --------------------------------------------------------------------------- |
| `authenticate` | `authenticate(token)` gives the principal, or None.                         |
| `authorize`    | `authorize(principal, action, resource)` gives True to allow the request.   |
| `run_turn`     | `run_turn(turn, session_id)` replaces the built-in agent loop.              |
| `on_answer`    | `on_answer(approval, approved)` gets each answer of an approval.            |
| `on_error`     | `on_error(error)` gets each error that the API does not send to the client. |
| `tracer`       | An OpenTelemetry tracer for the spans of the API. See "OpenTelemetry".      |

The hooks are plain functions. The routes call them in the thread pool.
`foreman.bridge.emit(session_id, event)` sends an event to the room of a session (ADR 0026).
The Dovetail server is a small port of the Dovetail Ruby server (ADR 0053). Give it a
`broker` (`dovetail={"broker": PostgresBroker(connect)}`) for servers in more than one process.

## The agent runtime

With no `run_turn` hook, the built-in runtime runs the agent turns in the background (ADR 0130):
the model loop, the session, turn and tool-call machines, stop, approvals, budgets and the
token and cost totals.

| Option         |                                                                                        |
| -------------- | -------------------------------------------------------------------------------------- |
| `provider_for` | `provider_for(agent, provider_record)` gives the provider (`AnthropicProvider`, ...).  |
| `vault`        | A `Vault`. With no `provider_for`, the provider record and its `credentialRef` choose. |
| `tools`        | `{name: callable(arguments)}` for the tools with `execution: server`.                  |
| `webhooks`     | A `Webhooks` client for the webhook tools and the hooks (allow list, signature).       |
| `prices`       | `{model: {"input", "output", "cacheRead", "cacheWrite"}}`, USD for a million tokens.   |
| `max_steps`    | The most model calls in one turn. Default 20.                                          |

A list takes `page[size]` (1 to 1000) and `page[after]`, and then has `links.next`. Uploads:
`POST /foreman/attachments/{id}/content` with the bytes (`content_store`,
`max_attachment_bytes`, default 10 MiB).

## OpenTelemetry

Give `tracer=` to `Foreman` (ADR 0065). The tracer has the shape of the OpenTelemetry API:
`start_as_current_span(name, kind=..., attributes=...)`. `opentelemetry.trace.get_tracer(
"foreman-fastapi")` is one, but the package does not depend on `opentelemetry-api`. When that
package is installed, the spans get its `SpanKind` and an `ERROR` status. With no tracer, the
API makes no span. The tests use the real API and SDK (the `test` extra).

- `<method> <route>` (kind `SERVER`), for each request, as `GET /foreman/sessions/{id}`:
  `http.request.method`, `http.route`, `url.path`, `http.response.status_code`,
  `foreman.resource.type`, and `error.type` for a 5xx answer.
- `invoke_agent <agent>` (kind `INTERNAL`), for each call of the `run_turn` hook:
  `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.agent.id`, `gen_ai.conversation.id`,
  `gen_ai.request.model`, `foreman.turn.id`, and `foreman.turn.state` after the hook. An
  exception of the hook is recorded, with its class in `error.type`. The span ends when the
  hook returns. The built-in runtime makes it for each agent turn, with the spans below.
- `chat <model>` (kind `CLIENT`), for each model call: `gen_ai.provider.name`,
  `gen_ai.request.model`, `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`.
- `execute_tool <tool>` (kind `INTERNAL`), for each tool run: `gen_ai.tool.name`,
  `gen_ai.tool.call.id`, `gen_ai.tool.type` and `foreman.tool.execution`.

## Tests

```bash
pip install -e 'python/foreman-fastapi[test]'
python3 -m unittest discover -s python/foreman-fastapi/tests -t python/foreman-fastapi/tests
PYTHONPATH=packages/conformance/python python3 -m unittest discover -s python/foreman-fastapi/conformance
```

`foreman_fastapi/schemas.json` is a copy of the schemas of `packages/protocol/json`. The README
of `ruby/foreman-harness` shows how to copy it again.

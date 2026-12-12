# Observability

Foreman has four tools to see what an agent does: the inspector panel, OpenTelemetry spans,
session record and replay with an eval runner, and cost tracking.

## The inspector

`<Inspector>` of `@foreman-ts/inspector` shows the turns of a session, the prompt of each turn,
the cache hits, the tool calls, the tokens, the cost, the latency and the state of each
machine.

```gts
import { Chat, ChatSession } from '@foreman-ts/ember'
import { Inspector } from '@foreman-ts/inspector'

const session = new ChatSession({ id: 's1', user, connection, agents }).start()
const Debug = <template>
  <Chat @session={{session}} />
  <Inspector @session={{session}} />
</template>
```

The prompt of a turn is the history that the client has: each turn before it, as
`<author>: <text>`. The server adds the system prompt, the skills and the tools. The latency
comes from the start and end times of each turn and tool call. For the last session events,
and for a latency that includes the time before the turn starts, give
`@trace={{trace}}`: an `InspectorTrace` that wraps the connection (`trace.wrap(connection)`).

## OpenTelemetry

The turn runner makes a `chat <model>` span for each model request and an `execute_tool
<tool>` span for each tool run, through the `TurnTracer` seam of core. The Node server makes
the HTTP spans and an `invoke_agent <agent>` span for each agent turn with
`@opentelemetry/api`. Give `tracer`, or register an OpenTelemetry SDK.

The run of a turn continues after the answer to `POST /foreman/turns`. So the `invoke_agent`
span has a link to the span of that request, and starts its own trace.

The spans use the GenAI attribute names: `gen_ai.operation.name`, `gen_ai.request.model`,
`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, the cache tokens, and
`foreman.cost_usd`. The [Rails engine](../servers/rails.md) and the
[FastAPI package](../servers/fastapi.md) make the `invoke_agent`, `chat` and `execute_tool`
spans with a `tracer` of the host.

## Record and replay

```ts
import { ReplayProvider, SessionRecorder } from '@foreman-ts/evals'
import { parseRecording, stringifyRecording } from '@foreman-ts/evals'

const recorder = new SessionRecorder({ name: 'weather' })
const recorded = recorder.provider(provider)
const text = stringifyRecording(recorder.recording())
const replay = new ReplayProvider(parseRecording(text))
```

Run the session on `recorded`, then keep `text` in a file. The recording format (version 1)
has the provider requests, the chunks of each answer, and the session events.
`ReplayProvider` plays a recording with no network and no key. The
[live demo](https://ember-workbench.dev/foreman/guide/demo) uses it.

## Evals

`runEval` runs each case as one agent turn, and runs the checks of the case on the result.
The checks are data, so a file can hold them. `judge` is the model of the `judge` checks.

```ts
import { formatReport, runEval } from '@foreman-ts/evals'

const report = await runEval({
  provider,
  model: 'claude-sonnet-5-5',
  judge: { provider: judge, model: 'claude-haiku-5-5' },
  cases: [
    {
      name: 'weather',
      input: 'Weather in Oslo?',
      checks: [
        { type: 'textContains', text: 'sunny' },
        { type: 'maxCostUsd', max: 0.01 },
        { type: 'judge', rubric: 'The answer gives the weather of Oslo.' },
      ],
    },
  ],
})
const text = formatReport(report)
```

| `type`                                                                         | Fields                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------ |
| `textContains`, `textExcludes`                                                 | `text`, or `pattern` with optional `flags` |
| `toolCalled`                                                                   | `name`, optional `arguments`               |
| `toolNotCalled`                                                                | `name`                                     |
| `turnState`                                                                    | `state`                                    |
| `maxSteps`, `maxInputTokens`, `maxOutputTokens`, `maxCostUsd`, `maxDurationMs` | `max`                                      |
| `judge`                                                                        | `rubric`, optional `name`                  |

The judge model reads the question, the tool calls and the answer, and gives a JSON verdict.
No verdict fails the check. The cost of the judge is in `judgeCostUsd` of the report. The
verdict can change between runs, so do not use the judge as the only gate.

An unknown `type` or a missing field throws before a case runs. `approve: true` on a case
approves each `ask` tool call. `runEvals` takes check objects (`textContains(...)`,
`llmJudge(...)`, `check(name, test)`), and a check can be async. To run an eval file in CI,
use [`foreman eval`](../cli/index.md).

## Cost

Each `usage` event has the cost of its request. A `LoopAgent` uses its `price`, or the entry of
its model in `MODEL_PRICES` (Anthropic and OpenAI list prices). A provider with a host name
uses its table in `HOSTED_MODEL_PRICES` (Groq, Fireworks AI). `price: null` turns the cost off.
The Node server keeps totals in `server.costs`, a `CostTracker`:

```ts
import { CostTracker, createForemanServer } from '@foreman-ts/server'

const costs = new CostTracker({ onCost: entry => save(entry) })
const server = createForemanServer({ authenticate, costs })
const totals = server.costs.session(sessionId)
```

`session(id)`, `user(id)`, `agent(id)`, `turn(id)` and `total()` give
`{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd, requests }`. The
totals stay in memory: `onCost` gets each entry, so you can keep it. Each turn and each
session resource also has `usage` and `costUsd`.

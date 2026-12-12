# Testing

Foreman tests need no network, no Docker and no keys. Component tests use harnesses and the
`@harnessed-ts/should` matchers. Agent tests use fakes, scripts and recordings.

## Harnesses

Each component of `@foreman-ts/ember` has a harness in `@foreman-ts/test-support`. Each harness
extends `ForemanHarness`, which extends `ComponentHarness` of `@harnessed-ts/core`. `state()`
reads the `data-state` of the host (the state of its machine), and `text()` reads its text.

| Harness                  | Component                    |
| ------------------------ | ---------------------------- |
| `ChatHarness`            | `Chat`, with child harnesses |
| `ThreadHarness`          | `Thread`                     |
| `TurnHarness`            | `Turn`                       |
| `ComposerHarness`        | `Composer`                   |
| `TurnBarHarness`         | `TurnBar`                    |
| `AgentPickerHarness`     | `AgentPicker`                |
| `SkillsPanelHarness`     | `SkillsPanel`                |
| `ToolCallHarness`        | `ToolCall`                   |
| `ApprovalHarness`        | `Approval`                   |
| `PresenceHarness`        | `Presence`                   |
| `MarkdownHarness`        | `Markdown`                   |
| `VoiceButtonHarness`     | `VoiceButton`                |
| `SpeechIndicatorHarness` | `SpeechIndicator`            |
| `LiveryHarness`          | `Livery`                     |
| `LauncherHarness`        | `Launcher`                   |
| `InspectorHarness`       | `Inspector`                  |

## The matchers

Register the matchers once, in the test setup:

```ts
import '@harnessed-ts/should/register'
```

Then await each check. `harness.method.should` calls the method when the check runs:

```ts
const chat = new ChatHarness(ember())
await chat.composer.write('Make a plan.')
await chat.state.should.equal('agentTurn')
await chat.composer.state.should.equal('locked')
await chat.thread.bodies.should.eql(['Make a plan.', 'Step one.'])
await chat.thread.turns.nth(1).toolCalls.name.should.equal('search')
```

Do not use `assert.*`, `expect(...)` or raw DOM queries in a component test. Unit tests of
plain logic can use Vitest `expect`.

## A fake server

`FakeChatConnection` is a `ChatConnection` for tests and stories. The test sends events and
resources, and reads the commands that the session sent.

```ts
import { settled } from '@ember/test-helpers'
import { ChatSession } from '@foreman-ts/ember'
import { ConnectionHarness, FakeChatConnection } from '@foreman-ts/test-support'

const fake = new FakeChatConnection({ session: 's1', settle: settled })
const session = new ChatSession({ id: 's1', user, connection: fake, agents }).start()

await fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
await fake.answer({ id: 'a1', by: 'planner', parent: 'u1', text: 'Hello.' })
await fake.turn$('a1', 'requestHuman', 'approval')
await new ConnectionHarness(ember(), fake).commandTypes.should.eql(['message'])
```

`FakeToasts` and `ToastsHarness` check the notifications. The voice tests use
`FakeSpeechToText`, `FakeTextToSpeech`, `FakeAmplitudeSource` and `ManualFrames`.

## Fake providers

`FakeProvider` streams answers from a script:

```ts
import { FakeProvider } from '@foreman-ts/test-support'

const provider = new FakeProvider([
  FakeProvider.toolCall('search', { q: 'Halifax' }),
  FakeProvider.text('It is 4 degrees in Halifax.'),
])
const agent = new LoopAgent({ name: 'helper', provider, model: 'test', tools })
```

`RecordedFetch` answers from recorded HTTP streams (SSE, NDJSON or JSON) in small pieces. The
provider packages use it with the files in their `recordings/` folders.

## Scripted agents

`ScriptedAgent` of `@foreman-ts/core/contract` plays one list of steps for each turn: `text`,
`toolCall` with its result, `localCall`, `usage`, `error` and `hang`.

```ts
import { ScriptedAgent } from '@foreman-ts/core/contract'

const agent = new ScriptedAgent('planner', [
  [{ text: 'Step one.' }, { usage: { inputTokens: 10, outputTokens: 3 } }],
])
```

## Replay

`ReplayProvider` of `@foreman-ts/evals` plays a recording of a real session. Use it for evals
and for demos. See [observability](../features/observability.md).

```ts
import { ReplayProvider, parseRecording } from '@foreman-ts/evals'

const provider = new ReplayProvider(parseRecording(text), { match: 'request' })
```

## Contract suites

Each suite gives a list of cases `{ name, run }` and does not depend on a test runner:

| Suite                                                 | For                    |
| ----------------------------------------------------- | ---------------------- |
| `agentContract` (`@foreman-ts/core/contract`)         | Each agent adapter     |
| `skillStoreContract` (`@foreman-ts/skills/contract`)  | Each skill store       |
| `memoryStoreContract` (`@foreman-ts/memory/contract`) | Each memory store      |
| `@foreman-ts/conformance`                             | Each server, over HTTP |

```ts
import { agentContract } from '@foreman-ts/core/contract'
import type { ContractContext } from '@foreman-ts/core/contract'

const create = (context: ContractContext) => makeAgent(context.scenario)
for (const c of agentContract({ create })) it(c.name, c.run)
```

The guide tests do the same in QUnit: `docs-app/tests/guide/testing/index-test.gts`.

```bash
pnpm test:guide
```

## Stories

Each component has Jig stories in `test-app/app/stories/`. Each story runs its play function and
an axe audit in the light and the dark theme. See them live at
[ember-workbench.dev/foreman/stories](https://ember-workbench.dev/foreman/stories/).

## Live tests

The gate does not run the tests that need a live service. Each one is an opt-in
`pnpm test:live:<area>` script. The list is in `docs/gate.md` of the repo.

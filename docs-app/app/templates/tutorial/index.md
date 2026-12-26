# Your first chat

In this tutorial, you add a chat with one agent to an Ember app. You start a local Foreman
server with the CLI, register a provider and an agent, show the chat with the components of
`@foreman-ts/ember`, and test it with a harness.

You need Node 24, an Ember 6.12 app with Joinery, and a key of a model provider. To work with
no key, use the echo agent of the dev server (step 2).

## 1. Install

```bash
pnpm add @foreman-ts/ember @foreman-ts/livery @ember-joinery/ember
pnpm add --save-dev @foreman-ts/cli @foreman-ts/server @foreman-ts/provider-anthropic
pnpm add --save-dev @foreman-ts/test-support @harnessed-ts/core @harnessed-ts/ember @harnessed-ts/should
```

## 2. Start a dev server

`foreman dev` runs a Foreman server in memory. With no module, an echo agent answers each turn.
To use a real model, give a module with the `agents` option of the server:

```js
// foreman.server.mjs
import { loopAgents } from '@foreman-ts/server'
import { AnthropicProvider } from '@foreman-ts/provider-anthropic'

export default {
  agents: loopAgents({
    // With no vault, `secret` is null. This module reads the key from the environment.
    createProvider: () => new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY ?? '' }),
  }),
}
```

In production, give `loopAgents` a `vault`. Then `secret` is the value of the
`credentialRef` of the provider (`vault:<name>` or `env:<NAME>`).

Write the provider and the agent in a config file. The provider holds a credential reference,
never the key itself:

```ts
// foreman.config.ts
import type { ForemanConfig } from '@foreman-ts/cli'

export default {
  providers: [{ name: 'anthropic', kind: 'anthropic', credentialRef: 'env:ANTHROPIC_API_KEY' }],
  agents: [
    {
      name: 'Helper',
      kind: 'loop',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      instructions: 'Answer in short sentences.',
    },
  ],
} satisfies ForemanConfig
```

```bash
ANTHROPIC_API_KEY=... foreman dev --port 4000 --user joe --module foreman.server.mjs -f foreman.config.ts
```

The dev server accepts one token: `--token`, then `FOREMAN_TOKEN`, then `dev`. The principal of
that token is the `--user` (default `dev`). Check the agent with `foreman agent list`, and the
principal with `foreman whoami`.

## 3. Connect the session

A `ChatSession` is the client copy of one session. It gets the events and the resources from a
`ChatConnection`, and sends the commands of the user to it. `ForemanFeed` gives the real
connection: Dovetail for the events, and the JSON:API for the commands.

```ts
// app/components/support-chat.gts (the class part)
import Component from '@glimmer/component'
import type Owner from '@ember/owner'
import { ChatSession, ForemanFeed } from '@foreman-ts/ember'
import type { SyncClientLike } from '@foreman-ts/ember'

interface Args {
  sessionId: string
  agentId: string
  client: SyncClientLike // the Dovetail SyncClient of the app
  feed: ForemanFeed // its `feed.sink()` is the StoreSink of that SyncClient
}

export default class SupportChat extends Component<{ Args: Args }> {
  session: ChatSession

  constructor(owner: Owner, args: Args) {
    super(owner, args)
    const connection = args.feed.connection({
      session: args.sessionId,
      user: 'joe',
      client: args.client,
      baseUrl: 'http://localhost:4000',
      getToken: () => 'dev',
    })
    this.session = ChatSession.for(this, {
      id: args.sessionId,
      user: { id: 'joe', name: 'Joe' },
      connection,
      agents: [{ id: args.agentId, name: 'Helper' }],
    })
  }
}
```

The session id comes from `POST /foreman/sessions`. The agent id is the id of the agent
resource. The `user` of the connection is the id of the principal of the token (`joe` here): the
server makes it the `authorId` of each user turn. `ChatSession.for(owner, options)` stops the session when the owner is destroyed.

The Dovetail SyncClient comes from `@dovetail-ts/core`. See the
[Dovetail guide](https://ember-workbench.dev/dovetail/guide/) for its transport and its queue. Give
`feed.sink(storeSink(store))` to it, so that WarpDrive gets the resources too.

## 4. Show the chat

```gts
import { Chat, Launcher, Livery } from '@foreman-ts/ember'

<template>
  <Livery as |l|>
    <Launcher @options={{l.launcher}} @mode='side-panel' @header='Helper'>
      <Chat @session={{this.session}} />
    </Launcher>
  </Livery>
</template>
```

`<Livery>` with no `@livery` applies the default Foreman livery. `<Launcher>` puts the chat in a
side panel with a trigger. `<Chat>` shows the thread, the turn bar, the composer, the people,
the agent picker and the skills panel. Type a message, and the agent answers. The composer
locks while the agent holds the turn. The **Stop** button of the turn bar stops the turn, and the
turn bar shows the cost of the session.

## 5. Test it

Tests use the harnesses of `@foreman-ts/test-support` and the `@harnessed-ts/should`
matchers, with a `FakeChatConnection` in place of the server:

```gts
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Chat, ChatSession } from '@foreman-ts/ember'
import { ChatHarness, FakeChatConnection } from '@foreman-ts/test-support'

module('Support chat', function (hooks) {
  setupRenderingTest(hooks)

  test('shows the answer of the agent', async function () {
    const fake = new FakeChatConnection({ session: 's1', settle: settled })
    const session = new ChatSession({
      id: 's1',
      user: { id: 'joe', name: 'Joe' },
      connection: fake,
      agents: [{ id: 'helper', name: 'Helper' }],
    }).start()
    await render(<template><Chat @session={{session}} /></template>)

    const chat = new ChatHarness(ember())
    await chat.composer.write('Hello')
    await fake.userTurn({ id: 'u1', by: 'joe', text: 'Hello' })
    await fake.answer({ id: 'a1', by: 'helper', parent: 'u1', text: 'Hi, Joe.' })
    await chat.thread.bodies.should.eql(['Hello', 'Hi, Joe.'])
    session.stop()
  })
})
```

The test setup registers the matchers once: `import '@harnessed-ts/should/register'`. See
[the testing guide](../testing/index.md).

## Next steps

- Give the agent a tool: [tool execution](../features/tool-execution.md).
- Brand the chat: [livery and launcher](../features/livery-and-launcher.md).
- Add voice: [voice](../features/voice.md).
- Before production, read [safety](../features/safety.md).

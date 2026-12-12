# @foreman-ts/ember

The Ember components of Foreman: the chat, the thread, the turns, the composer, the turn bar,
the agent picker, the skills panel, tool calls, approvals, presence, voice, the livery and the
launcher. They use Joinery components and tokens, and read their state from Switchyard
machines. It is a v2 addon. Install it with
`pnpm add @foreman-ts/ember`.

```gts
import { Chat, ChatSession, Launcher, Livery, VoiceButton } from '@foreman-ts/ember'

<template>
  <Livery as |l|>
    <Launcher @options={{l.launcher}} @header='Helper'>
      <Chat @session={{this.session}}>
        <:actions><VoiceButton @session={{this.voice}} @mode='toggle' /></:actions>
      </Chat>
    </Launcher>
  </Livery>
</template>
```

- `ChatSession` is the client copy of one session. It takes a `ChatConnection`.
- `ForemanFeed` gives the real connection: Dovetail for the events, the JSON:API for the
  commands (stop, multi-agent turns, skill toggles for the session, uploads; ADR 0140).
  `feed.sink()` is the StoreSink of the Dovetail SyncClient.
- `LocalConnection` runs a core `Agent` in the page, with no server (ADR 0143).
- `Chat` yields each part (`Thread`, `Composer`, `TurnBar`, `AgentPicker`, `SkillsPanel`,
  `Presence`) when you give it a block.
- `Livery` applies a livery of `@foreman-ts/livery`. `Launcher` is the shell: bubble, side panel,
  full page or inline. Under a strict Content Security Policy, give both `@nonce` (ADR 0146).
- `VoiceButton` and `SpeechIndicator` take a `VoiceSession` of `@foreman-ts/voice`.

Each component has a harness in `@foreman-ts/test-support` and Jig stories in `test-app`. The
[guide](https://ember-workbench.dev/foreman/guide/) has a page for each part.

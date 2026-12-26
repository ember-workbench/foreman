# 0075: The live demo

Status: accepted, 2026-12-04. Milestone M11. Decisions 4, 28 and 30.

## Context

Decision 28 asks for a demo as in Marquetry: recorded replays by default, the key of the
visitor or an OpenRouter sign-in for live calls, a voice demo, and a livery switcher. The site
(`docs/site/`) is static HTML on GitHub Pages, so it cannot run a Node server. The guide
(`docs-app`) is an Ember app that the build puts in `docs/site/guide/`. The Node server imports
`node:crypto`, so it does not run in a browser.

## Decision

- **Where.** The demo is the route `/demo` of `docs-app` (`ForemanDemo` in
  `app/components/foreman-demo.gts`). The site shows `guide/demo` in a frame. In the frame, the
  route has no guide chrome. On its own page, it has the shared header and footer of the
  Workbench (changed on 2026-12-26). So the demo uses the real `@foreman-ts/ember` components (Chat,
  Livery, Launcher, VoiceButton), and the guide build ships it with no second build.
- **The browser-only mode.** `LocalConnection` (`app/demo/local-connection.ts`) is a
  `ChatConnection` that runs a core `Agent` in the page for each message. It gives the chat the
  same session events and resources as the Node server: the user turn and its message, `submit`,
  the turn and tool-call machine events of the runner, `token.delta`, the tool-call resources,
  the usage and cost of the turn, `agentDone` or `stop`, and a notification. It supports
  `message`, `stop` (it aborts the run) and `answer` (an `ask` tool). It refuses edit,
  regenerate, mode and skill commands with a clear message. It is a demo part, not a package:
  a later wave can move it to `@foreman-ts/ember` as the browser-only connection of decision 4.
- **Replay.** Each recorded prompt has a recording in the format of `@foreman-ts/evals`
  (version 1, ADR 0067), in `app/demo/recordings.ts`. `ReplayProvider` (`sequence` mode, with a
  pace of 120 ms for each chunk) plays it under a `LoopAgent`, so the tool call runs the real
  loop with a fixed `weather` tool. A typed message in replay mode gets a recorded note that
  tells the visitor how to go live. The recordings are written by hand.
- **Live.** The visitor selects OpenRouter, Anthropic or OpenAI, and types a key, or signs in
  with OpenRouter (OAuth PKCE, S256). The key stays in the memory of the component. The page
  sends it only to the provider, with the provider packages and `fetch`. The page keeps only the
  PKCE verifier in the session storage during the sign-in. Anthropic needs the header
  `anthropic-dangerous-direct-browser-access`.
- **Voice.** The voice button uses `webSpeechRecognition` and `webSpeechSynthesis` when the
  browser has them. Else the button does not show, and a note says why.
- **Livery.** A menu applies `defaultLivery` and each of `exampleLiveries`. The persona of the
  livery gives the name and the accent of the agent.
- **State.** The chat, the turns and the voice use their Switchyard machines. The menus of the
  demo are form values, not status flags, so the demo has no machine of its own (docs-app has no
  Switchyard dependency).
- **Tests.** `tests/integration/foreman-demo-test.gts` and `tests/acceptance/demo-test.ts` use
  the harnesses of `@foreman-ts/test-support`, a local `DemoHarness`, and the `should` matchers.
  They run in replay mode with no network. `tests/unit/live-test.ts` tests the PKCE and key
  exchange with a fake `fetch`.

## Consequences

`docs-app` depends on `@foreman-ts/core`, `ember`, `evals`, `livery`, `provider-anthropic`,
`provider-openai` and `voice` (workspace packages). The guide loads the Joinery CSS for the
demo. The demo shows no multi-agent turns, no history operations and no gen-UI parts. The live
mode was not tested against a live provider in the gate.

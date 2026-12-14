# Local Claude Code

A Foreman agent can run the Claude Code of your computer. Claude Code then uses its own login.
When you log in to Claude Code with a Claude Pro or Max account, the turns use the usage of
that plan, and not API credits.

Use this for your own work on your own computer. The terms of Anthropic do not let a product
give the claude.ai login of one person to other users. A Foreman server for other users needs
an API key.

## Before you start

1. Install Claude Code, and log in with your claude.ai account:

   ```bash
   claude
   ```

   In Claude Code, type `/login`, and select the Claude account.

2. Remove `ANTHROPIC_API_KEY` from the environment of the agent. When this variable is set,
   Claude Code uses the key, and the turns use API credits. The samples on this page remove it.

## The server module

`ClaudeAgent` (see [agent SDKs](./agent-sdks.md)) starts Claude Code through the Claude Agent
SDK. The module gives a `ClaudeAgent` for each agent resource of the kind `sdk`:

```ts
// foreman.server.ts
import type { DevModuleOptions } from '@foreman-ts/cli'
import { ClaudeAgent } from '@foreman-ts/agent-sdk/claude'

// Claude Code uses the login of this computer only when there is no API key.
const { ANTHROPIC_API_KEY: _key, ...env } = process.env

export default {
  agents: agent => {
    const { name, kind, model, instructions } = agent.attributes
    if (kind !== 'sdk') throw new Error(`This module has no agent of the kind ${kind}.`)
    return new ClaudeAgent({
      name,
      options: {
        env,
        cwd: process.cwd(),
        ...(model === null ? {} : { model }),
        ...(instructions === null ? {} : { systemPrompt: instructions }),
        // Claude Code can read files with no question. Other tools follow its permission rules.
        allowedTools: ['Read', 'Glob', 'Grep'],
      },
    })
  },
} satisfies DevModuleOptions
```

The agent resource has no provider: Claude Code is the model and the loop.

```ts
// foreman.config.ts
import type { ForemanConfig } from '@foreman-ts/cli'

export default {
  agents: [
    {
      name: 'Claude',
      kind: 'sdk',
      model: 'sonnet',
      instructions: 'You help with the code in this folder. Answer in short sentences.',
    },
  ],
} satisfies ForemanConfig
```

## Start it and chat

Use Node 24. It runs the `.ts` module with no build step.

```bash
foreman dev --port 4000 --module foreman.server.ts -f foreman.config.ts
```

In a second terminal:

```bash
foreman chat --agent Claude
```

## Other ways to run Claude Code

[CLI agents](./cli-agents.md) also run the local Claude Code. Give each one the same `env`
with no `ANTHROPIC_API_KEY`.

| Agent         | Command                                  | What you get                                     |
| ------------- | ---------------------------------------- | ------------------------------------------------ |
| `ClaudeAgent` | The Claude Agent SDK                     | Text, tool calls, Foreman tools, usage and cost. |
| `AcpAgent`    | `npx -y @zed-industries/claude-code-acp` | Text, tool calls and permission requests.        |
| `StdioAgent`  | `claude -p <prompt>`                     | Text only.                                       |

```ts
import { AcpAgent, StdioAgent } from '@foreman-ts/agent-acp'

const { ANTHROPIC_API_KEY: _key, ...env } = process.env

const acp = new AcpAgent({
  name: 'claude-code',
  command: 'npx',
  args: ['-y', '@zed-industries/claude-code-acp'],
  env,
  keepSession: true,
})

const stdio = new StdioAgent({
  name: 'claude',
  command: 'claude',
  promptArgs: prompt => ['-p', prompt],
  env,
})
```

## Things to know

- The limits of your plan apply. A long agent loop can use all of the usage of a period.
- `ClaudeAgent` gives a cost for each turn. The SDK calculates it from the tokens. Anthropic
  does not charge it to a Pro or Max login.
- The demo [`examples/local-claude`](https://github.com/ember-workbench/foreman/tree/main/examples/local-claude)
  has these files. In the repo, run `pnpm server` and `FOREMAN_TOKEN=dev pnpm chat` in that
  folder.

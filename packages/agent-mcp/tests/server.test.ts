import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ProviderMessage } from '@foreman-ts/protocol'
import { McpClient, agentMcpServer } from '../src/index.ts'
import type { ServableAgent, ServedApproval, ServedEvent, ServedInput } from '../src/index.ts'

const textOf = (message: ProviderMessage) =>
  message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')

/** A small Foreman agent for the tests: it plays text pieces, then ends as the scenario says. */
class TestAgent implements ServableAgent {
  readonly name = 'helper'
  readonly inputs: ServedInput[] = []
  aborted = false
  #pieces: string[]
  #end: 'done' | 'error' | 'hold'

  constructor(pieces: string[], end: 'done' | 'error' | 'hold' = 'done') {
    this.#pieces = pieces
    this.#end = end
  }

  async *run(
    input: ServedInput,
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<ServedEvent> {
    this.inputs.push(input)
    for (const text of this.#pieces) {
      await Promise.resolve()
      yield { type: 'text-delta', message: `${input.turnId}-m1`, text }
    }
    if (this.#end === 'hold') {
      await new Promise<void>(resolve => {
        const stop = () => {
          this.aborted = true
          resolve()
        }
        if (options.signal?.aborted) stop()
        else options.signal?.addEventListener('abort', stop)
      })
      yield { type: 'done', result: { state: 'cancelled', error: null, messages: [] } }
      return
    }
    const text = this.#pieces.join('')
    yield this.#end === 'error'
      ? { type: 'done', result: { state: 'error', error: 'The agent failed.', messages: [] } }
      : {
          type: 'done',
          result: {
            state: 'done',
            error: null,
            messages: [
              {
                id: `${input.turnId}-m1`,
                message: { role: 'assistant', content: [{ type: 'text', text }] },
              },
            ],
          },
        }
  }
}

/** An agent that plays the events of a script, or throws the error of the script. */
class ScriptAgent implements ServableAgent {
  readonly name = 'helper'
  options: Parameters<ServableAgent['run']>[1]
  #events: ServedEvent[]
  #failure: unknown

  constructor(events: ServedEvent[], failure?: unknown) {
    this.#events = events
    this.#failure = failure
  }

  async *run(
    _input: ServedInput,
    options: Parameters<ServableAgent['run']>[1],
  ): AsyncGenerator<ServedEvent> {
    this.options = options
    await Promise.resolve()
    yield* this.#events
    if (this.#failure !== undefined) throw this.#failure
  }
}

const done = (result: unknown): ServedEvent => ({ type: 'done', result })

/** The text of the first block of a tool result. */
const firstText = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as { text: string }[])[0].text

async function connect(agent: ServableAgent, options: Parameters<typeof agentMcpServer>[1] = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await agentMcpServer(agent, options).connect(serverSide)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(clientSide)
  return client
}

describe('agentMcpServer', () => {
  it('lists one tool for the agent', async () => {
    const client = await connect(new TestAgent([]), { description: 'Answers questions.' })
    const { tools } = await client.listTools()
    expect(tools).toEqual([
      {
        name: 'helper',
        description: 'Answers questions.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'The message to the agent.' },
            history: {
              type: 'array',
              description: 'The earlier messages of the conversation, oldest first.',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', enum: ['user', 'assistant'] },
                  text: { type: 'string' },
                },
                required: ['role', 'text'],
              },
            },
          },
          required: ['prompt'],
        },
      },
    ])
    expect(client.getServerVersion()?.name).toBe('helper')
  })

  it('runs a turn and gives the answer as text and structured content', async () => {
    const agent = new TestAgent(['Hello ', 'from the agent.'])
    const client = await connect(agent)
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Say hello.' } })
    expect(result).toMatchObject({
      content: [{ type: 'text', text: 'Hello from the agent.' }],
      structuredContent: { state: 'done', text: 'Hello from the agent.' },
    })
    expect(result.isError).not.toBe(true)
  })

  it('gives the history and the prompt to the agent', async () => {
    const agent = new TestAgent(['Your name is Ada.'])
    const client = await connect(agent)
    await client.callTool({
      name: 'helper',
      arguments: {
        prompt: 'What is my name?',
        history: [
          { role: 'user', text: 'My name is Ada.' },
          { role: 'assistant', text: 'Hello, Ada.' },
        ],
      },
    })
    expect(agent.inputs[0].turnId).toMatch(/^mcp-\d+$/)
    expect(agent.inputs[0].history.map(m => `${m.role}: ${textOf(m)}`)).toEqual([
      'user: My name is Ada.',
      'assistant: Hello, Ada.',
      'user: What is my name?',
    ])
  })

  it('gives a failed turn as an error result', async () => {
    const client = await connect(new TestAgent(['Part '], 'error'))
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'The agent failed.' }],
    })
  })

  it('refuses a call with no prompt', async () => {
    const client = await connect(new TestAgent([]))
    const result = await client.callTool({ name: 'helper', arguments: {} })
    expect(result).toMatchObject({ isError: true })
  })

  it('sends the text as progress notifications', async () => {
    const client = await connect(new TestAgent(['Hello ', 'there.']))
    const messages: string[] = []
    await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } }, undefined, {
      onprogress: progress => messages.push(progress.message ?? ''),
    })
    expect(messages).toEqual(['Hello ', 'there.'])
  })

  it('sends no progress notification when the client does not ask for progress', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await agentMcpServer(new TestAgent(['Hello '])).connect(serverSide)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const unknown: string[] = []
    client.fallbackNotificationHandler = async notification => {
      unknown.push(notification.method)
    }
    const errors: Error[] = []
    client.onerror = error => errors.push(error)
    await client.connect(clientSide)
    await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(unknown).toEqual([])
    expect(errors).toEqual([])
  })

  it('stops the turn when the client cancels the call', async () => {
    const agent = new TestAgent(['Wait'], 'hold')
    const client = await connect(agent)
    const controller = new AbortController()
    const call = client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } }, undefined, {
      signal: controller.signal,
      onprogress: () => controller.abort(),
    })
    await expect(call).rejects.toThrow()
    await expect.poll(() => agent.aborted).toBe(true)
  })

  it('works with the Foreman MCP client', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await agentMcpServer(new TestAgent(['Hi.']), { toolName: 'ask_helper' }).connect(serverSide)
    const client = await McpClient.connect(clientSide)
    expect(await client.callTool('ask_helper', { prompt: 'Hello' })).toMatchObject({
      ok: true,
      text: 'Hi.',
    })
    await client.close()
  })

  it('refuses a call of a tool that the server does not have', async () => {
    const client = await connect(new TestAgent([]))
    const result = await client.callTool({ name: 'other', arguments: { prompt: 'Hi' } })
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'No tool has the name other.' }],
    })
  })

  it('names the tool from the name of the agent', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const agent = new ScriptAgent([])
    Object.defineProperty(agent, 'name', { value: 'my agent!' })
    await agentMcpServer(agent).connect(serverSide)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await client.connect(clientSide)
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['my_agent_'])
  })

  it('refuses a history that is not a list', async () => {
    const client = await connect(new TestAgent([]))
    const result = await client.callTool({
      name: 'helper',
      arguments: { prompt: 'Hi', history: 'earlier' },
    })
    expect(result).toMatchObject({ isError: true })
    expect(firstText(result)).toBe('The history must be a list.')
  })

  it.each([
    ['a message that is not an object', 'hello'],
    ['a message with a wrong role', { role: 'system', text: 'Hi' }],
    ['a message with no text', { role: 'user' }],
  ])('refuses a history with %s', async (_name, item) => {
    const client = await connect(new TestAgent([]))
    const result = await client.callTool({
      name: 'helper',
      arguments: { prompt: 'Hi', history: [item] },
    })
    expect(result).toMatchObject({ isError: true })
    expect(firstText(result)).toBe(
      'Each message of the history needs a role (user or assistant) and a text.',
    )
  })

  it('gives the message of an error that the agent throws', async () => {
    const client = await connect(new ScriptAgent([], new Error('It broke.')))
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(result).toMatchObject({ isError: true })
    expect(firstText(result)).toBe('It broke.')
  })

  it('gives the text of a value that the agent throws', async () => {
    const client = await connect(new ScriptAgent([], 'plain failure'))
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(firstText(result)).toBe('plain failure')
  })

  it('gives an error when the agent ends with no result', async () => {
    const client = await connect(new ScriptAgent([{ type: 'text-delta', text: 'Hi' }]))
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(result).toMatchObject({ isError: true })
    expect(firstText(result)).toBe('The agent ended with no result.')
  })

  it('ignores a result that is not an object', async () => {
    const client = await connect(new ScriptAgent([done('finished')]))
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(firstText(result)).toBe('The agent ended with no result.')
  })

  it.each([
    ['cancelled', { state: 'cancelled' }, 'The turn was cancelled.'],
    ['another state', { state: 'paused' }, 'The turn ended in paused.'],
    ['no state', {}, 'The turn ended in error.'],
    ['an error text', { state: 'cancelled', error: 'Stopped.' }, 'Stopped.'],
  ])('gives the error of a turn that ends with %s', async (_name, result, text) => {
    const client = await connect(new ScriptAgent([done(result)]))
    const called = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(called).toMatchObject({ isError: true })
    expect(firstText(called)).toBe(text)
  })

  it('gives the streamed text when the result has no assistant message', async () => {
    const client = await connect(
      new ScriptAgent([
        { type: 'text-delta', text: 'Streamed ' },
        { type: 'text-delta', text: 'text.' },
        { type: 'text-delta', text: 7 },
        done({ state: 'done', messages: [] }),
      ]),
    )
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(result).toMatchObject({
      content: [{ type: 'text', text: 'Streamed text.' }],
      structuredContent: { state: 'done', text: 'Streamed text.' },
    })
  })

  it('gives the text of the last assistant message of the result', async () => {
    const assistant = (text: unknown) => ({
      message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'image' }] },
    })
    const client = await connect(
      new ScriptAgent([
        done({
          state: 'done',
          messages: [
            assistant('First.'),
            assistant('Last.'),
            { message: { role: 'user', content: [] } },
            { message: { role: 'assistant', content: 'plain' } },
            'junk',
          ],
        }),
      ]),
    )
    const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(firstText(result)).toBe('Last.')
  })

  it('gives no approve function to the agent when the client cannot elicit', async () => {
    const agent = new ScriptAgent([done({ state: 'done', messages: [] })])
    const client = await connect(agent)
    await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
    expect(agent.options?.signal).toBeInstanceOf(AbortSignal)
    expect(agent.options?.approve).toBeUndefined()
  })

  it.each([
    ['accept', { approved: true }],
    ['decline', { approved: false, reason: 'decline' }],
    ['cancel', { approved: false, reason: 'cancel' }],
  ] as const)(
    'asks the client to approve a call, and the client answers %s',
    async (action, answer) => {
      const asked: ServedApproval[] = []
      const agent: ServableAgent = {
        name: 'helper',
        async *run(_input, options) {
          const request = { toolCall: 'c1', name: 'search', arguments: { q: 'x' } }
          asked.push(request)
          const approval = await options?.approve?.(request, new AbortController().signal)
          yield { type: 'text-delta', text: JSON.stringify(approval) }
          yield { type: 'done', result: { state: 'done', messages: [] } }
        },
      }
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await agentMcpServer(agent).connect(serverSide)
      const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        { capabilities: { elicitation: {} } },
      )
      const messages: string[] = []
      client.setRequestHandler(ElicitRequestSchema, request => {
        messages.push(request.params.message)
        return { action }
      })
      await client.connect(clientSide)
      const result = await client.callTool({ name: 'helper', arguments: { prompt: 'Hi' } })
      expect(messages).toEqual(['The agent helper asks to run the tool search. Approve the call?'])
      expect(firstText(result)).toBe(JSON.stringify(answer))
    },
  )
})

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type {
  McpSdkServerConfigWithInstance,
  Options,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import type { ContractContext, ContractSubject } from '@foreman-ts/core/contract'
import { CONTRACT, agentContract, contractTool } from '@foreman-ts/core/contract'
import { ClaudeAgent } from '../src/claude.ts'
import type { ClaudeQuery } from '../src/claude.ts'

/** The SDK messages of a recording: one JSON message on each line. */
function recording(name: string): SDKMessage[] {
  return readFileSync(new URL(`../recordings/claude/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as SDKMessage)
}

/** A fake `query` that plays a recording, and keeps each call. */
function fakeQuery(name: string, options: { hold?: boolean } = {}) {
  const calls: { prompt: string; options: Options }[] = []
  const query: ClaudeQuery = params => {
    const prompt = typeof params.prompt === 'string' ? params.prompt : ''
    calls.push({ prompt, options: params.options ?? {} })
    const signal = params.options?.abortController?.signal
    return (async function* () {
      for (const message of recording(name)) {
        await Promise.resolve()
        yield message
      }
      if (options.hold)
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new Error('Claude Code process aborted by user')),
          )
        })
    })()
  }
  return { query, calls }
}

const line = (value: object) => ({ ...value, uuid: crypto.randomUUID(), session_id: 's' })

/**
 * A fake `query` that acts as the SDK with an in-process MCP server: it calls the Foreman tool
 * of `options.mcpServers.foreman` with an MCP client, then answers with the text of the scenario.
 */
function bridgedQuery(scenario: string) {
  const calls: { prompt: string; options: Options }[] = []
  const query: ClaudeQuery = params => {
    const options = params.options ?? {}
    calls.push({ prompt: typeof params.prompt === 'string' ? params.prompt : '', options })
    const signal = options.abortController?.signal
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (scenario === 'text' || scenario === 'cancel') {
        yield* recording(scenario)
        if (scenario === 'cancel')
          await new Promise((_resolve, reject) =>
            signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          )
        return
      }
      const server = options.mcpServers?.foreman as McpSdkServerConfigWithInstance
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.instance.connect(serverSide)
      const client = new Client({ name: 'claude-code', version: '1.0.0' })
      await client.connect(clientSide)
      const { tools } = await client.listTools()
      const name = `mcp__foreman__${tools[0].name}`
      yield line({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name, input: CONTRACT.toolArguments }],
        },
      }) as unknown as SDKMessage
      const result = await client.callTool({
        name: tools[0].name,
        arguments: CONTRACT.toolArguments,
      })
      const content = result.content as { type: string; text: string }[]
      yield line({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content,
              is_error: result.isError === true,
            },
          ],
        },
      }) as unknown as SDKMessage
      const answer = result.isError === true ? CONTRACT.deniedText : CONTRACT.toolText
      yield line({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'msg_2', role: 'assistant', content: [{ type: 'text', text: answer }] },
      }) as unknown as SDKMessage
      yield line({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      }) as unknown as SDKMessage
      await client.close()
    })()
  }
  return { query, calls }
}

function subject(context: ContractContext): ContractSubject {
  const fake = fakeQuery(context.scenario, { hold: context.scenario === 'cancel' })
  const agent = new ClaudeAgent({ name: 'claude', query: fake.query })
  return { agent, received: () => fake.calls.map(call => call.prompt) }
}

async function collect(events: AsyncIterable<AgentEvent>) {
  const all: AgentEvent[] = []
  for await (const event of events) all.push(event)
  const last = all.at(-1)
  if (last?.type !== 'done') throw new Error('no done')
  return { events: all, result: last.result as TurnResult }
}

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

describe('ClaudeAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({ create: subject })) it(c.name, c.run)
  })

  describe('the agent contract suite, with Foreman tools in an SDK MCP server', () => {
    for (const c of agentContract({
      create: context => {
        const fake = bridgedQuery(context.scenario)
        return new ClaudeAgent({ name: 'claude', query: fake.query, tools: context.tools })
      },
      scenarios: ['text', 'tool', 'approval', 'cancel'],
    }))
      it(c.name, c.run)
  })

  it('gives the Foreman tools as an SDK MCP server, and allows them', async () => {
    const fake = bridgedQuery('tool')
    const agent = new ClaudeAgent({
      name: 'claude',
      query: fake.query,
      tools: [contractTool()],
      options: { allowedTools: ['Read'] },
    })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(fake.calls[0].options.allowedTools).toEqual(['Read', 'mcp__foreman__lookup'])
    expect(events.filter(e => e.type === 'tool-call')).toEqual([
      expect.objectContaining({ toolCall: 'toolu_1', name: CONTRACT.toolName }),
    ])
  })

  it('gives the text of the stream events one time', async () => {
    const fake = fakeQuery('text')
    const agent = new ClaudeAgent({ name: 'claude', query: fake.query })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(events.flatMap(e => (e.type === 'text-delta' ? [e.text] : []))).toEqual([
      'Hello ',
      'from the agent.',
    ])
  })

  it('gives the usage and the cost of the result', async () => {
    const fake = fakeQuery('text')
    const agent = new ClaudeAgent({ name: 'claude', query: fake.query })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.usage).toEqual({
      inputTokens: 34,
      outputTokens: 5,
      cacheReadTokens: 20,
      cacheWriteTokens: 4,
    })
    expect(result.costUsd).toBe(0.0012)
  })

  it('skips the messages of subagents', async () => {
    const fake = fakeQuery('tool')
    const agent = new ClaudeAgent({ name: 'claude', query: fake.query })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(
      events.filter(e => e.type === 'tool-call').map(e => e.type === 'tool-call' && e.name),
    ).toEqual(['lookup'])
  })

  it('sends the options, the abort controller and the earlier history as a transcript', async () => {
    const fake = fakeQuery('history')
    const agent = new ClaudeAgent({
      name: 'claude',
      query: fake.query,
      options: { model: 'claude-sonnet-4-5', cwd: '/work' },
    })
    await collect(
      agent.run({
        turnId: 't1',
        history: [
          user('My name is Ada.'),
          { role: 'assistant', content: [{ type: 'text', text: 'Hello, Ada.' }] },
          user('What is my name?'),
        ],
      }),
    )
    const call = fake.calls[0]
    expect(call.options).toMatchObject({
      model: 'claude-sonnet-4-5',
      cwd: '/work',
      includePartialMessages: true,
    })
    expect(call.options.abortController).toBeInstanceOf(AbortController)
    expect(call.prompt).toBe(
      'The conversation so far:\n\nUser: My name is Ada.\n\nAssistant: Hello, Ada.\n\nWhat is my name?',
    )
  })

  it('aborts the query when the turn stops', async () => {
    const fake = fakeQuery('cancel', { hold: true })
    const agent = new ClaudeAgent({ name: 'claude', query: fake.query })
    const controller = new AbortController()
    for await (const event of agent.run(
      { turnId: 't1', history: [user('Hi')] },
      { signal: controller.signal },
    ))
      if (event.type === 'text-delta') controller.abort()
    expect(fake.calls[0].options.abortController?.signal.aborted).toBe(true)
  })
  describe('the messages of the SDK', () => {
    /** A fake `query` that plays the given messages. */
    const playing =
      (messages: object[]): ClaudeQuery =>
      () =>
        (async function* (): AsyncGenerator<SDKMessage> {
          for (const message of messages) yield line(message) as unknown as SDKMessage
        })()
    const resultOf = (fields: object) => ({
      type: 'result',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      ...fields,
    })
    const errorOf = async (messages: object[]) => {
      const agent = new ClaudeAgent({ name: 'claude', query: playing(messages) })
      const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
      return result.error
    }

    it('fails the turn with the errors of a failed result', async () => {
      const messages = [
        resultOf({ subtype: 'error_during_execution', is_error: true, errors: ['One.', 'Two.'] }),
      ]
      expect(await errorOf(messages)).toBe('One. Two.')
    })

    it('fails the turn with the subtype of a failed result that has no errors', async () => {
      const messages = [resultOf({ subtype: 'error_max_turns', is_error: true, errors: [] })]
      expect(await errorOf(messages)).toBe('The Claude agent stopped: error_max_turns.')
    })

    const assistant = (...content: object[]) => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm1', role: 'assistant', content },
    })

    it('closes the query when a message fails the turn', async () => {
      let closed = false
      const query: ClaudeQuery = () =>
        (async function* (): AsyncGenerator<SDKMessage> {
          try {
            yield line(
              resultOf({ subtype: 'error_max_turns', is_error: true, errors: [] }),
            ) as unknown as SDKMessage
            yield line(assistant()) as unknown as SDKMessage
          } finally {
            closed = true
          }
        })()
      const agent = new ClaudeAgent({ name: 'claude', query })
      await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
      expect(closed).toBe(true)
    })

    it('closes the query when a call of a Foreman tool fails the turn', async () => {
      const fake = bridgedQuery('approval')
      let closed = false
      const query: ClaudeQuery = params =>
        (async function* () {
          try {
            yield* fake.query(params)
          } finally {
            closed = true
          }
        })()
      const agent = new ClaudeAgent({ name: 'claude', query, tools: [contractTool('ask')] })
      const approve = () => Promise.reject(new Error('No store.'))
      const { result } = await collect(
        agent.run({ turnId: 't1', history: [user('Hi')] }, { approve }),
      )
      expect(result).toMatchObject({ state: 'error', error: 'No store.' })
      await vi.waitFor(() => expect(closed).toBe(true))
    })

    it('gives a foreman tool that the turn does not have as a remote call', async () => {
      const agent = new ClaudeAgent({
        name: 'claude',
        query: playing([
          assistant(
            { type: 'thinking', thinking: 'Hm.' },
            { type: 'text', text: 'Look.' },
            { type: 'tool_use', id: 'u1', name: 'mcp__foreman__gone', input: null },
            { type: 'tool_use', id: 'u2', name: 'lookup', input: {} },
          ),
          { type: 'system', subtype: 'init' },
          resultOf({ subtype: 'success', is_error: false }),
        ]),
        tools: [contractTool()],
      })
      const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
      const calls = events.flatMap(e => (e.type === 'tool-call' ? [[e.name, e.arguments]] : []))
      expect(calls).toEqual([
        ['mcp__foreman__gone', {}],
        ['lookup', {}],
      ])
      expect(events).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'Look.' }))
    })

    it('gives a failed tool result and an own tool call, and skips a text result', async () => {
      const agent = new ClaudeAgent({
        name: 'claude',
        query: playing([
          {
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              id: 'm1',
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'u1', name: 'Read', input: { path: 'a' } }],
            },
          },
          { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: 'Plain.' } },
          {
            type: 'user',
            parent_tool_use_id: null,
            message: {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: 'u1', content: 'No file.', is_error: true },
              ],
            },
          },
          resultOf({ subtype: 'success', is_error: false }),
        ]),
      })
      const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
      expect(events.filter(e => e.type === 'tool-call')).toEqual([
        expect.objectContaining({ toolCall: 'u1', name: 'Read', arguments: { path: 'a' } }),
      ])
      expect(events.filter(e => e.type === 'tool-result')).toEqual([
        expect.objectContaining({
          toolCall: 'u1',
          outcome: expect.objectContaining({ ok: false, error: 'No file.' }),
        }),
      ])
    })
  })
})

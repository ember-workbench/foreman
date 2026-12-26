import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Client } from '@langchain/langgraph-sdk'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import type { ContractContext, ContractSubject } from '@foreman-ts/core/contract'
import { CONTRACT, agentContract, contractTool } from '@foreman-ts/core/contract'
import type { RecordedRequest } from '@foreman-ts/test-support'
import { RecordedFetch, heldResponse } from '@foreman-ts/test-support'
import { LangGraphAgent, toLangGraphMessages } from '../src/langgraph.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/langgraph/${name}.sse`, import.meta.url), 'utf8')

const SSE = { 'content-type': 'text/event-stream' }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The human texts of the input of each request. */
function humanTexts(requests: readonly RecordedRequest[]): string[] {
  return requests.flatMap(request => {
    const body = request.body
    if (!isObject(body) || !isObject(body.input) || !Array.isArray(body.input.messages)) return []
    return body.input.messages.flatMap(message =>
      isObject(message) && message.type === 'human' && typeof message.content === 'string'
        ? [message.content]
        : [],
    )
  })
}

const clientOf = (fetch: typeof globalThis.fetch) =>
  new Client({
    apiUrl: 'https://graph.test',
    apiKey: null,
    callerOptions: { fetch, maxRetries: 0 },
  })

function subject(context: ContractContext): ContractSubject {
  if (context.scenario === 'cancel') {
    const client = clientOf(async (_url, init) =>
      heldResponse(recording('cancel'), init?.signal, { headers: SSE }),
    )
    return { agent: new LangGraphAgent({ name: 'graph', client, assistantId: 'agent' }) }
  }
  const recorded = new RecordedFetch([
    { body: recording(context.scenario), headers: SSE, chunkSize: 23 },
  ])
  const agent = new LangGraphAgent({
    name: 'graph',
    client: clientOf(recorded.fetch),
    assistantId: 'agent',
  })
  return { agent, received: () => humanTexts(recorded.requests) }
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

/** A graph that ends its run at a call of a Foreman tool; the next run gets the result. */
function foremanSubject(context: ContractContext): ContractSubject {
  if (context.scenario === 'cancel') return subject(context)
  const second = context.scenario === 'approval' ? 'after-denial' : 'after-tool'
  const recorded = new RecordedFetch(
    context.scenario === 'text'
      ? [{ body: recording('text'), headers: SSE }]
      : [
          { body: recording('client-call'), headers: SSE },
          { body: recording(second), headers: SSE },
        ],
  )
  const agent = new LangGraphAgent({
    name: 'graph',
    client: clientOf(recorded.fetch),
    assistantId: 'agent',
    tools: context.tools,
  })
  return { agent, received: () => humanTexts(recorded.requests) }
}

describe('LangGraphAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({ create: subject })) it(c.name, c.run)
  })

  describe('the agent contract suite, with Foreman tools that the graph gives back', () => {
    for (const c of agentContract({
      create: foremanSubject,
      scenarios: ['text', 'tool', 'approval', 'cancel'],
    }))
      it(c.name, c.run)
  })

  it('sends the Foreman tools, then a new run with the call and its result', async () => {
    const recorded = new RecordedFetch([
      { body: recording('client-call'), headers: SSE },
      { body: recording('after-tool'), headers: SSE },
    ])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
      tools: [contractTool()],
    })
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(recorded.requests[0].body).toMatchObject({
      input: {
        tools: [
          {
            type: 'function',
            function: { name: CONTRACT.toolName, parameters: contractTool().inputSchema },
          },
        ],
      },
    })
    expect(recorded.requests[1].body).toMatchObject({
      input: {
        messages: [
          { type: 'human', content: 'Hi' },
          {
            type: 'ai',
            tool_calls: [{ id: 'call_1', name: CONTRACT.toolName, args: CONTRACT.toolArguments }],
          },
          { type: 'tool', tool_call_id: 'call_1', content: CONTRACT.toolResult },
        ],
      },
    })
  })

  it('sends only the tool results to a thread', async () => {
    const recorded = new RecordedFetch([
      { body: recording('client-call'), headers: SSE },
      { body: recording('after-tool'), headers: SSE },
    ])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
      threadId: 'thread-1',
      tools: [contractTool()],
    })
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(recorded.requests[1].body).toMatchObject({
      input: { messages: [{ type: 'tool', tool_call_id: 'call_1' }] },
    })
  })

  it('posts a stateless run with the history and the messages stream mode', async () => {
    const recorded = new RecordedFetch([{ body: recording('text'), headers: SSE }])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
    })
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(recorded.requests[0].url).toBe('https://graph.test/runs/stream')
    expect(recorded.requests[0].body).toMatchObject({
      assistant_id: 'agent',
      input: { messages: [{ type: 'human', content: 'Hi' }] },
      stream_mode: ['messages-tuple'],
    })
  })

  it('asks the server to cancel the run when the stream closes', async () => {
    const recorded = new RecordedFetch([{ body: recording('text'), headers: SSE }])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
    })
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(recorded.requests[0].body).toMatchObject({ on_disconnect: 'cancel' })
  })

  it('sends only the new message to a thread', async () => {
    const recorded = new RecordedFetch([{ body: recording('text'), headers: SSE }])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
      threadId: 'thread-1',
    })
    await collect(agent.run({ turnId: 't1', history: [user('Old'), user('Hi')] }))
    expect(recorded.requests[0].url).toBe('https://graph.test/threads/thread-1/runs/stream')
    expect(recorded.requests[0].body).toMatchObject({
      input: { messages: [{ type: 'human', content: 'Hi' }] },
    })
  })

  it('sends the full history to a stateless run, and takes the thread from a function', async () => {
    const recorded = new RecordedFetch([
      { body: recording('text'), headers: SSE },
      { body: recording('text'), headers: SSE },
    ])
    const history = [user('Old'), user('Hi')]
    const config = { name: 'graph', client: clientOf(recorded.fetch), assistantId: 'agent' }
    await collect(new LangGraphAgent(config).run({ turnId: 't1', history }))
    const threadId = (input: { turnId: string }) => `thread-of-${input.turnId}`
    await collect(new LangGraphAgent({ ...config, threadId }).run({ turnId: 't2', history }))
    expect(humanTexts(recorded.requests)).toEqual(['Old', 'Hi', 'Hi'])
    expect(recorded.requests[0].body).not.toHaveProperty('input.tools')
    expect(recorded.requests[1].url).toContain('/threads/thread-of-t2/')
  })

  it('stops after the most runs, and marks the result of a failed call', async () => {
    const recorded = new RecordedFetch(
      [1, 2].map(count => ({
        body: recording('client-call').replaceAll('call_1', `call_${count}`),
        headers: SSE,
      })),
    )
    const tool = {
      ...contractTool(),
      run: () => {
        throw new Error('No index.')
      },
    }
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
      tools: [tool],
      maxRuns: 2,
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.error).toBe('The LangGraph agent made more than 2 runs.')
    expect(recorded.requests).toHaveLength(2)
    expect(recorded.requests[1].body).toMatchObject({
      input: {
        messages: [
          { type: 'human', content: 'Hi' },
          { type: 'ai', tool_calls: [{ id: 'call_1', name: CONTRACT.toolName }] },
          {
            type: 'tool',
            tool_call_id: 'call_1',
            name: CONTRACT.toolName,
            content: 'No index.',
            status: 'error',
          },
        ],
      },
    })
  })

  it('gives the usage of the AI messages', async () => {
    const recorded = new RecordedFetch([{ body: recording('tool'), headers: SSE }])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.usage).toEqual({
      inputTokens: 22,
      outputTokens: 8,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
    })
  })

  it('reads content as a list of blocks', async () => {
    const recorded = new RecordedFetch([{ body: recording('blocks'), headers: SSE }])
    const agent = new LangGraphAgent({
      name: 'graph',
      client: clientOf(recorded.fetch),
      assistantId: 'agent',
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.messages[0].message.content).toEqual([{ type: 'text', text: 'Hello there.' }])
  })
  describe('the messages of the stream', () => {
    const sse = (...parts: { event: string; data: unknown }[]) =>
      parts.map(part => `event: ${part.event}\ndata: ${JSON.stringify(part.data)}\n\n`).join('')
    const message = (fields: object) => ({
      event: 'messages',
      data: [{ content: '', id: 'm1', type: 'AIMessageChunk', ...fields }, {}],
    })
    const run = async (body: string) => {
      const recorded = new RecordedFetch([{ body, headers: SSE }])
      const agent = new LangGraphAgent({
        name: 'graph',
        client: clientOf(recorded.fetch),
        assistantId: 'agent',
      })
      return collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    }

    it('fails the turn with a default message when the error has none', async () => {
      const { result } = await run(sse({ event: 'error', data: { error: 'ValueError' } }))
      expect(result.error).toBe('The LangGraph run failed.')
    })

    it('joins the chunks of each call by its index or its id, and skips a bad chunk', async () => {
      const chunks = (...tool_call_chunks: unknown[]) => message({ tool_call_chunks })
      const { events } = await run(
        sse(
          chunks({ index: 0, id: 'c1', name: 'one', args: '{"a":' }, 'bad'),
          chunks({ index: 0, args: '1}' }, { id: 'c2', name: 'two', args: null }),
          message({
            tool_calls: [null, { id: 3, name: 'x' }, { id: 'c9' }, { id: 'c3', name: 'y' }],
          }),
          message({ tool_calls: 'none' }),
        ),
      )
      const calls = events.flatMap(e =>
        e.type === 'tool-call' ? [[e.toolCall, e.name, e.arguments]] : [],
      )
      expect(calls).toEqual([
        ['c1', 'one', { a: 1 }],
        ['c2', 'two', {}],
        ['c3', 'y', {}],
      ])
    })

    it('gives a tool call that came whole, and a failed tool result', async () => {
      const { events } = await run(
        sse(
          message({ tool_calls: [{ id: 'c1', name: 'lookup', args: { q: 1 } }] }),
          message({ type: 'tool', tool_call_id: 'c1', content: 'No.', status: 'error' }),
          { event: 'messages', data: 'not a message' },
          { event: 'messages', data: [null, {}] },
        ),
      )
      expect(events.filter(e => e.type === 'tool-call')).toEqual([
        expect.objectContaining({ toolCall: 'c1', name: 'lookup', arguments: { q: 1 } }),
      ])
      expect(events.filter(e => e.type === 'tool-result')).toEqual([
        expect.objectContaining({
          toolCall: 'c1',
          outcome: expect.objectContaining({ ok: false, error: 'No.' }),
        }),
      ])
    })
  })
})

describe('toLangGraphMessages', () => {
  it('maps text, tool calls and tool results', () => {
    expect(
      toLangGraphMessages([
        user('Hi'),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Look.' },
            { type: 'tool-call', id: 'c1', name: 'lookup', arguments: { q: 1 } },
          ],
        },
        { role: 'user', content: [{ type: 'tool-result', id: 'c1', result: 'ok' }] },
      ]),
    ).toEqual([
      { type: 'human', content: 'Hi' },
      { type: 'ai', content: 'Look.', tool_calls: [{ id: 'c1', name: 'lookup', args: { q: 1 } }] },
      { type: 'tool', content: 'ok', tool_call_id: 'c1', name: 'lookup' },
    ])
  })

  it('keeps a failed result, a result of an unknown call and an answer with no call', () => {
    expect(
      toLangGraphMessages([
        { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
        {
          role: 'user',
          content: [{ type: 'tool-result', id: 'c9', result: 'No.', isError: true }],
        },
      ]),
    ).toStrictEqual([
      { type: 'ai', content: 'Hi' },
      { type: 'tool', content: 'No.', tool_call_id: 'c9', name: 'unknown', status: 'error' },
    ])
  })
})

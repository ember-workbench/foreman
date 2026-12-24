import { readFileSync } from 'node:fs'
import { TaskState } from '@a2a-js/sdk'
import type { Part, StreamResponse, Task, TaskStatus } from '@a2a-js/sdk'
import { describe, expect, it } from 'vitest'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import type { ContractContext, ContractSubject } from '@foreman-ts/core/contract'
import { agentContract } from '@foreman-ts/core/contract'
import type { RecordedRequest } from '@foreman-ts/test-support'
import { RecordedFetch, heldResponse } from '@foreman-ts/test-support'
import type { A2AClient } from '../src/index.ts'
import { A2AAgent } from '../src/index.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/${name}`, import.meta.url), 'utf8')

const SSE = { 'content-type': 'text/event-stream' }
const JSON_TYPE = { 'content-type': 'application/json' }
const card = () => ({ body: recording('agent-card.json'), headers: JSON_TYPE })

/** The texts of the parts of the messages that the client sent. */
function sentTexts(requests: readonly RecordedRequest[]): string[] {
  return requests.flatMap(request => {
    const body = request.body
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return []
    const params = body.params
    if (typeof params !== 'object' || params === null || Array.isArray(params)) return []
    const message = params.message
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return []
    const parts = Array.isArray(message.parts) ? message.parts : []
    return parts.flatMap(part =>
      typeof part === 'object' &&
      part !== null &&
      !Array.isArray(part) &&
      typeof part.text === 'string'
        ? [part.text]
        : [],
    )
  })
}

const STREAMS: Record<string, string> = {
  text: 'text.sse',
  history: 'history.sse',
  error: 'error.sse',
}

function subject(context: ContractContext): ContractSubject {
  if (context.scenario === 'cancel') {
    const requests: string[] = []
    const agent = new A2AAgent({
      name: 'remote',
      url: 'https://agent.test',
      fetch: async (input, init) => {
        const url = String(input)
        requests.push(url)
        if (url.endsWith('agent-card.json'))
          return new Response(recording('agent-card.json'), { headers: JSON_TYPE })
        const body = typeof init?.body === 'string' ? init.body : ''
        if (body.includes('CancelTask'))
          return new Response(recording('cancelled-task.json'), { headers: JSON_TYPE })
        return heldResponse(recording('cancel.sse'), init?.signal, { headers: SSE })
      },
    })
    return { agent }
  }
  const recorded = new RecordedFetch([
    card(),
    { body: recording(STREAMS[context.scenario]), headers: SSE, chunkSize: 19 },
  ])
  const agent = new A2AAgent({ name: 'remote', url: 'https://agent.test', fetch: recorded.fetch })
  return { agent, received: () => sentTexts(recorded.requests) }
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

describe('A2AAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({
      create: subject,
      // A2A has no tool calls in its protocol, so the tool and approval scenarios do not apply.
      scenarios: ['text', 'history', 'error', 'cancel'],
    }))
      it(c.name, c.run)
  })

  it('reads the agent card, then sends the last user message as JSON-RPC', async () => {
    const recorded = new RecordedFetch([card(), { body: recording('text.sse'), headers: SSE }])
    const agent = new A2AAgent({
      name: 'remote',
      url: 'https://agent.test',
      fetch: recorded.fetch,
      contextId: 'session-1',
    })
    await collect(agent.run({ turnId: 't1', history: [user('Old'), user('Hi')] }))
    expect(recorded.requests[0].url).toBe('https://agent.test/.well-known/agent-card.json')
    const request = recorded.requests[1]
    expect(request.url).toBe('https://agent.test/a2a')
    expect(request.headers.accept).toBe('text/event-stream')
    expect(request.body).toMatchObject({
      jsonrpc: '2.0',
      method: 'SendStreamingMessage',
      params: {
        message: {
          messageId: 't1-u',
          contextId: 'session-1',
          role: 'ROLE_USER',
          parts: [{ text: 'Hi' }],
        },
      },
    })
  })

  it('reads the card one time for many turns', async () => {
    const recorded = new RecordedFetch([
      card(),
      { body: recording('history.sse'), headers: SSE },
      { body: recording('history.sse').replace('"id":1', '"id":2'), headers: SSE },
    ])
    const agent = new A2AAgent({ name: 'remote', url: 'https://agent.test', fetch: recorded.fetch })
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    const { result } = await collect(agent.run({ turnId: 't2', history: [user('Hi')] }))
    expect(result.state).toBe('done')
    expect(recorded.requests).toHaveLength(3)
  })

  it('gives the artifacts as the answer, not the progress messages', async () => {
    const recorded = new RecordedFetch([card(), { body: recording('text.sse'), headers: SSE }])
    const agent = new A2AAgent({ name: 'remote', url: 'https://agent.test', fetch: recorded.fetch })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    const texts = events.flatMap(e => (e.type === 'text-delta' ? [e.text] : []))
    expect(texts).toEqual(['Hello ', 'from the agent.'])
  })

  it('gives the question of an input-required task as the answer', async () => {
    const recorded = new RecordedFetch([
      card(),
      { body: recording('input-required.sse'), headers: SSE },
    ])
    const agent = new A2AAgent({ name: 'remote', url: 'https://agent.test', fetch: recorded.fetch })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.state).toBe('done')
    expect(result.messages[0].message.content).toEqual([{ type: 'text', text: 'Which city?' }])
  })

  it('continues an input-required task in the next turn of the context', async () => {
    const recorded = new RecordedFetch([
      card(),
      { body: recording('input-required.sse'), headers: SSE },
      { body: recording('input-answered.sse'), headers: SSE },
      { body: recording('history.sse').replace('"id":1', '"id":3'), headers: SSE },
    ])
    const agent = new A2AAgent({
      name: 'remote',
      url: 'https://agent.test',
      fetch: recorded.fetch,
      contextId: 'ctx-1',
    })
    await collect(agent.run({ turnId: 't1', history: [user('Weather?')] }))
    const { result } = await collect(agent.run({ turnId: 't2', history: [user('Paris')] }))
    expect(result.messages[0].message.content).toEqual([
      { type: 'text', text: 'It is sunny in Paris.' },
    ])
    await collect(agent.run({ turnId: 't3', history: [user('Thanks')] }))
    const taskIds = recorded.requests.slice(1).map(request => {
      const body = request.body as { params: { message: { taskId?: string } } }
      return body.params.message.taskId ?? ''
    })
    expect(taskIds).toEqual(['', 'task-1', ''])
  })

  it('fails the turn on a JSON-RPC error in the stream', async () => {
    const recorded = new RecordedFetch([card(), { body: recording('rpc-error.sse'), headers: SSE }])
    const agent = new A2AAgent({ name: 'remote', url: 'https://agent.test', fetch: recorded.fetch })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.state).toBe('error')
    expect(result.error).toContain('The remote agent failed.')
  })

  it('cancels the remote task when the signal aborts', async () => {
    const bodies: string[] = []
    const agent = new A2AAgent({
      name: 'remote',
      url: 'https://agent.test',
      fetch: async (input, init) => {
        if (String(input).endsWith('agent-card.json'))
          return new Response(recording('agent-card.json'), { headers: JSON_TYPE })
        const body = typeof init?.body === 'string' ? init.body : ''
        bodies.push(body)
        if (body.includes('CancelTask'))
          return new Response(recording('cancelled-task.json'), { headers: JSON_TYPE })
        return heldResponse(recording('cancel.sse'), init?.signal, { headers: SSE })
      },
    })
    const controller = new AbortController()
    for await (const event of agent.run(
      { turnId: 't1', history: [user('Hi')] },
      { signal: controller.signal },
    ))
      if (event.type === 'text-delta') controller.abort()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(
      bodies.some(body => body.includes('"method":"CancelTask"') && body.includes('task-1')),
    ).toBe(true)
  })
})

type Payload = StreamResponse['payload']
type Sent = Parameters<A2AClient['sendMessageStream']>[0]

const part = (content: Part['content']): Part => ({
  content,
  metadata: undefined,
  filename: '',
  mediaType: '',
})
const textPart = (value: string) => part({ $case: 'text', value })

const statusOf = (state: TaskState, parts?: Part[]): TaskStatus => ({
  state,
  timestamp: undefined,
  message: parts && message(parts),
})

const message = (parts: Part[]) => ({
  messageId: 'm',
  contextId: 'ctx',
  taskId: '',
  role: 2,
  parts,
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
})

const taskOf = (id: string, status: TaskStatus | undefined, parts: Part[] = []): Payload => ({
  $case: 'task',
  value: {
    id,
    contextId: 'ctx',
    status,
    artifacts: parts.length ? [artifact(parts)] : [],
    history: [],
    metadata: undefined,
  } satisfies Task,
})

const artifact = (parts: Part[]) => ({
  artifactId: 'a',
  name: '',
  description: '',
  parts,
  metadata: undefined,
  extensions: [],
})

const artifactUpdate = (taskId: string, parts?: Part[]): Payload => ({
  $case: 'artifactUpdate',
  value: {
    taskId,
    contextId: 'ctx',
    artifact: parts && artifact(parts),
    append: false,
    lastChunk: false,
    metadata: undefined,
  },
})

const statusUpdate = (taskId: string, status: TaskStatus | undefined): Payload => ({
  $case: 'statusUpdate',
  value: { taskId, contextId: 'ctx', status, metadata: undefined },
})

/** A client that gives one list of payloads for each turn, and keeps what it gets. */
function fakeClient(...turns: Payload[][]) {
  const sent: Sent[] = []
  const cancelled: string[] = []
  const client: A2AClient = {
    async *sendMessageStream(request) {
      sent.push(request)
      for (const payload of turns[sent.length - 1] ?? []) yield { payload }
    },
    cancelTask: async request => {
      cancelled.push(request.id)
      return taskOf(request.id, undefined)?.value as Task
    },
  }
  return { client, sent, cancelled }
}

const run = (agent: A2AAgent, turnId = 't1', history = [user('Hi')]) =>
  collect(agent.run({ turnId, history }))

const answerOf = (result: TurnResult) =>
  result.messages.flatMap(entry =>
    entry.message.content.flatMap(piece => (piece.type === 'text' ? [piece.text] : [])),
  )

describe('the payloads of the stream', () => {
  const agentOf = (client: A2AClient) => new A2AAgent({ name: 'remote', client, contextId: 'ctx' })

  it('gives the text of a direct message: text and data parts, and no file part', async () => {
    const parts = [
      textPart('Rain: '),
      part({ $case: 'data', value: { mm: 3 } }),
      part({ $case: 'url', value: 'https://files.test/a.png' }),
      part(undefined),
    ]
    const { client } = fakeClient([{ $case: 'message', value: message(parts) }, undefined])
    const { result } = await run(agentOf(client))
    expect(result.state).toBe('done')
    expect(answerOf(result)).toEqual(['Rain: {"mm":3}'])
  })

  it('gives the artifacts of a full task, and not its status message', async () => {
    const done = statusOf(TaskState.TASK_STATE_COMPLETED, [textPart('Ready.')])
    const { client } = fakeClient([taskOf('task-1', done, [textPart('The report')])])
    const { result } = await run(agentOf(client))
    expect(answerOf(result)).toEqual(['The report'])
  })

  it('takes updates with no artifact, no status and no task id', async () => {
    const { client } = fakeClient([
      artifactUpdate(''),
      statusUpdate('', undefined),
      statusUpdate('', statusOf(TaskState.TASK_STATE_WORKING, [textPart('Working')])),
      statusUpdate('', statusOf(TaskState.TASK_STATE_COMPLETED, [textPart('Done')])),
    ])
    const { result } = await run(agentOf(client))
    expect(result.state).toBe('done')
    expect(answerOf(result)).toEqual(['Done'])
  })

  for (const [state, parts, error] of [
    [TaskState.TASK_STATE_FAILED, undefined, 'The A2A task failed.'],
    [TaskState.TASK_STATE_REJECTED, [textPart('No.')], 'No.'],
    [TaskState.TASK_STATE_CANCELED, undefined, 'The A2A agent cancelled the task.'],
    [TaskState.TASK_STATE_CANCELED, [textPart('Shut down')], 'Shut down'],
  ] as const)
    it(`fails the turn with "${error}" for the task state ${TaskState[state]}`, async () => {
      const status = statusOf(state, parts && [...parts])
      const { client } = fakeClient([statusUpdate('task-1', status)])
      const { result } = await run(agentOf(client))
      expect(result).toMatchObject({ state: 'error', error })
    })

  it('keeps a waiting task while an update has no status, and drops it at the next state', async () => {
    const waiting = statusOf(TaskState.TASK_STATE_INPUT_REQUIRED, [textPart('City?')])
    const working = statusOf(TaskState.TASK_STATE_WORKING)
    const { client, sent } = fakeClient(
      [taskOf('task-1', waiting), statusUpdate('', undefined)],
      [statusUpdate('task-1', waiting), statusUpdate('task-1', working)],
      [],
    )
    const agent = agentOf(client)
    await run(agent, 't1')
    await run(agent, 't2')
    await run(agent, 't3')
    expect(sent.map(request => request.message?.taskId)).toEqual(['', 'task-1', ''])
  })

  it('uses the turn id as the context, or the function of the config', async () => {
    const first = fakeClient([])
    await run(new A2AAgent({ name: 'remote', client: first.client }), 't9', [])
    expect(first.sent[0].message).toMatchObject({ contextId: 't9', taskId: '' })
    expect(first.sent[0].message?.parts).toEqual([textPart('')])
    const second = fakeClient([])
    const contextId = (input: { turnId: string }) => `ctx-${input.turnId}`
    await run(new A2AAgent({ name: 'remote', client: second.client, contextId }), 't9')
    expect(second.sent[0].message?.contextId).toBe('ctx-t9')
  })

  it('cancels a continued task that gives no event with its id', async () => {
    const waiting = statusOf(TaskState.TASK_STATE_INPUT_REQUIRED, [textPart('City?')])
    const { client, cancelled } = fakeClient(
      [taskOf('task-1', waiting)],
      [artifactUpdate('', [textPart('x')])],
    )
    const agent = agentOf(client)
    await run(agent)
    const controller = new AbortController()
    const input = { turnId: 't2', history: [user('Paris')] }
    for await (const event of agent.run(input, { signal: controller.signal }))
      if (event.type === 'text-delta') controller.abort()
    expect(cancelled).toEqual(['task-1'])
  })

  /** Runs one turn that a person stops at its first text, and gives the cancelled tasks. */
  async function stopAt(payloads: Payload[]) {
    const { client, cancelled } = fakeClient(payloads)
    const controller = new AbortController()
    const events = agentOf(client).run(
      { turnId: 't1', history: [user('Hi')] },
      { signal: controller.signal },
    )
    for await (const event of events) if (event.type === 'text-delta') controller.abort()
    return cancelled
  }

  it('cancels the last known task: an update with no id keeps it, and one with an id sets it', async () => {
    const text = [textPart('x')]
    const working = statusOf(TaskState.TASK_STATE_WORKING)
    expect(await stopAt([taskOf('task-1', undefined), artifactUpdate('', text)])).toEqual([
      'task-1',
    ])
    expect(
      await stopAt([
        taskOf('task-1', undefined),
        statusUpdate('', working),
        artifactUpdate('', text),
      ]),
    ).toEqual(['task-1'])
    expect(await stopAt([statusUpdate('task-2', working), artifactUpdate('', text)])).toEqual([
      'task-2',
    ])
    expect(await stopAt([artifactUpdate('task-3', text)])).toEqual(['task-3'])
    expect(await stopAt([artifactUpdate('', text)])).toEqual([])
  })
})

// A turn and a session go on when a store, a client or a hook fails, and when a stop comes at a
// bad time.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoopAgent } from '@foreman-ts/core'
import type { Provider } from '@foreman-ts/core'
import type { SessionEvent } from '@foreman-ts/protocol'
import { MemorySnapshotStore } from '../src/index.ts'
import { agentTurn, send, testServer, until } from './helpers.ts'
import type { TestServer } from './helpers.ts'

type Attributes = Record<string, unknown>

async function listOf(server: TestServer, path: string) {
  const sent = await send(server, 'GET', path)
  return (sent.body as { data: { id: string; attributes: Attributes }[] }).data
}

const down = () => new Error('The database is down')

/** Turns that end only when the test says so. */
function openRuns() {
  const ends: (() => void)[] = []
  return { ends, runTurn: () => new Promise<void>(resolve => ends.push(resolve)) }
}

describe('a store that fails', () => {
  afterEach(() => void vi.restoreAllMocks())

  it('loads the machine of a session again after a snapshot that failed', async () => {
    const snapshots = new MemorySnapshotStore()
    const server = testServer({ snapshots })
    vi.spyOn(snapshots, 'get').mockRejectedValueOnce(down())
    await expect(server.runtime.machineOf('s1')).rejects.toThrow('The database is down')
    expect((await server.runtime.machineOf('s1')).state.value).toBe('idle')
  })

  it('frees the session when the store fails at the end of a turn', async () => {
    const errors: unknown[] = []
    const { ends, runTurn } = openRuns()
    const server = testServer({ runTurn, onError: error => errors.push(error) })
    const { session, turn } = await agentTurn(server)
    await until(() => ends.length === 1)
    vi.spyOn(server.resources, 'patch').mockRejectedValue(down())
    ends[0]?.()
    await server.runtime.settled(turn)
    vi.restoreAllMocks()
    expect(errors).toContainEqual(down())
    expect(await server.runtime.isBusy(session)).toBe(false)
  })

  it('sends no second end of a turn when the store fails after its end', async () => {
    const errors: unknown[] = []
    const { ends, runTurn } = openRuns()
    const server = testServer({ runTurn, onError: error => errors.push(error) })
    const sent: string[] = []
    server.bridge.onEvent((event: SessionEvent) => {
      if (event.type === 'machine' && event.machine === 'turn') sent.push(event.event)
    })
    const { turn } = await agentTurn(server)
    await until(() => ends.length === 1)
    const patch = server.resources.patch.bind(server.resources)
    vi.spyOn(server.resources, 'patch').mockImplementation((type, id, attributes) =>
      type === 'session' ? Promise.reject(down()) : patch(type, id, attributes),
    )
    ends[0]?.()
    await server.runtime.settled(turn)
    vi.restoreAllMocks()
    expect(sent).toEqual(['stream', 'finish'])
    expect(errors).toEqual([down()])
  })

  it('tells onError when the list of the hooks fails', async () => {
    const errors: unknown[] = []
    const server = testServer({
      webhooks: { allow: [], secretRef: 'vault:x' },
      onError: error => errors.push(error),
    })
    vi.spyOn(server.registry, 'list').mockRejectedValue(down())
    server.bridge.emit('s1', { type: 'notification', kind: 'run-done', title: 'Done' })
    await until(() => errors.length > 0)
    expect(errors).toEqual([down()])
  })
})

describe('a stop at a bad time', () => {
  const searching: Provider = {
    name: 'searching',
    async *stream() {
      yield { type: 'tool-call', id: 'c1', name: 'search', arguments: {} }
      yield { type: 'finish', reason: 'tool-use' }
    },
  }
  const runners: [string, Parameters<typeof testServer>[0]][] = [
    [
      'the runTurn seam',
      {
        runTurn: async run => {
          await run.callTool({ name: 'search', arguments: {} })
        },
      },
    ],
    [
      'a core agent',
      {
        agents: agent =>
          new LoopAgent({
            name: agent.attributes.name,
            provider: searching,
            model: 'm',
            tools: [
              {
                name: 'search',
                description: 'Finds.',
                inputSchema: { type: 'object' },
                approval: 'ask',
                run: () => 'found',
              },
            ],
          }),
      },
    ],
  ]

  it.each(runners)('stops while the approval goes to the clients, with %s', async (_, runner) => {
    const snapshots = new MemorySnapshotStore()
    const server = testServer({ snapshots, tools: { search: () => 'found' }, ...runner })
    // The turn machine goes to `awaitingHuman`, and its snapshot takes a long time.
    let release = () => {}
    let waits = false
    const put = snapshots.put.bind(snapshots)
    snapshots.put = async (key, snapshot) => {
      if (key.startsWith('turn:') && JSON.stringify(snapshot).includes('awaitingHuman') && !waits) {
        waits = true
        await new Promise<void>(resolve => (release = resolve))
      }
      return put(key, snapshot)
    }
    const { turn, session } = await agentTurn(server, {
      tools: [{ name: 'search', approval: 'ask' }],
    })
    await until(() => waits)
    const stopping = server.runtime.stopTurn(turn)
    await new Promise(resolve => setTimeout(resolve, 10))
    release()
    expect((await stopping).attributes.state).toBe('cancelled')
    expect(await server.runtime.isBusy(session)).toBe(false)
  })

  it('does not wait for a client tool of a turn that stopped', async () => {
    const server = testServer()
    const sent: string[] = []
    server.bridge.onEvent(event => sent.push(event.type))
    const result = await server.bridge.requestClientTool(
      's1',
      { toolCall: 'c1', turn: 't1', name: 'ask_user', arguments: {} },
      { timeoutMs: 60_000, signal: AbortSignal.abort() },
    )
    expect(result).toEqual({
      ok: false,
      error: { message: 'The turn stopped.', code: 'cancelled' },
    })
    expect(sent).toEqual([])
    expect(server.bridge.pendingToolCalls).toBe(0)
  })

  it.each(['a stop', 'an error of the model'])('keeps the text so far after %s', async how => {
    let fail = (_error: Error) => {}
    const provider: Provider = {
      name: 'cut',
      async *stream(_request, options) {
        yield { type: 'text-delta', text: 'Half of ' }
        yield { type: 'text-delta', text: 'an answer' }
        await new Promise((_resolve, reject) => {
          fail = reject
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
        })
      },
    }
    const server = testServer({
      agents: agent => new LoopAgent({ name: agent.attributes.name, provider, model: 'm' }),
    })
    const deltas: string[] = []
    server.bridge.onEvent(event => {
      if (event.type === 'token.delta') deltas.push(event.text)
    })
    const { turn } = await agentTurn(server)
    await until(() => deltas.length === 2)
    if (how === 'a stop') await server.runtime.stopTurn(turn)
    else fail(new Error('The connection closed'))
    await server.runtime.settled(turn)
    expect(await listOf(server, '/foreman/messages')).toMatchObject([
      {
        id: `${turn}-m1`,
        attributes: { role: 'assistant', parts: [{ type: 'text', text: 'Half of an answer' }] },
      },
    ])
  })

  it('keeps the tool call of a complete message, not only its text', async () => {
    let step = 0
    const provider: Provider = {
      name: 'steps',
      async *stream() {
        step += 1
        yield { type: 'text-delta', text: `Step ${step}` }
        if (step === 1) yield { type: 'tool-call', id: 'c1', name: 'gone', arguments: {} }
        yield { type: 'finish', reason: step === 1 ? 'tool-use' : 'stop' }
      },
    }
    const server = testServer({
      agents: agent => new LoopAgent({ name: agent.attributes.name, provider, model: 'm' }),
    })
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    const messages = await listOf(server, '/foreman/messages')
    expect(messages.find(message => message.id === `${turn}-m1`)?.attributes).toMatchObject({
      parts: [
        { type: 'text', text: 'Step 1' },
        { type: 'tool-call', toolCall: `${turn}-c1` },
      ],
    })
  })

  it('does not change a cancelled tool call when its approval gets an answer', async () => {
    const server = testServer({
      tools: { search: () => 'found' },
      runTurn: async run => {
        await run.callTool({ name: 'search', arguments: {} })
      },
    })
    const { turn } = await agentTurn(server, { tools: [{ name: 'search', approval: 'ask' }] })
    let approval: string | undefined
    for (let i = 0; i < 100 && approval === undefined; i++) {
      await new Promise(resolve => setTimeout(resolve, 1))
      approval = (await listOf(server, '/foreman/approvals'))[0]?.id
    }
    await server.runtime.stopTurn(turn)
    const before = await listOf(server, '/foreman/tool-calls')
    const answered = await send(server, 'PATCH', `/foreman/approvals/${approval}`, {
      body: { data: { type: 'approval', id: approval, attributes: { answer: 'approve' } } },
    })
    expect(answered.status).toBe(200)
    expect(before).toMatchObject([{ attributes: { state: 'cancelled', error: null } }])
    expect(await listOf(server, '/foreman/tool-calls')).toEqual(before)
  })
})

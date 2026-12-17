import { describe, expect, it, vi } from 'vitest'
import type { ChatConnection, ChatSink } from '../../src/chat/connection.ts'
import type { ParseError } from '@foreman-ts/protocol'

// Ember is not in the Vitest run. The session needs two things of it. `tracked` here only keeps
// the value of the field: the render tests in `test-app` check the tracking.
vi.mock('@glimmer/tracking', () => ({ tracked: () => (value: unknown) => value }))
vi.mock('@ember/destroyable', () => ({ registerDestructor: () => undefined }))

// The session uses the Ember decorators, which the plain `tsc` run of the tests cannot check
// (`tsconfig.tools.json`). So the test loads the session at run time, and it types the parts
// that it uses here.
interface TestNotice {
  kind: string
  title: string
  turn?: string
  toolCall?: string
}
interface TestMessage {
  id: string
  role: string
  text: string
}
interface TestCall {
  name: string
  arguments: unknown
  result: unknown
  trimmed: boolean
  outputHandle: string | null
  startedAt: string | null
  endedAt: string | null
  state: string
  reason: string | null
}
interface TestApproval {
  kind: string
  prompt: string
  options: readonly string[]
  toolCallId: string | null
  state: string
}
interface TestTurn {
  author: string
  authorId: string
  usage: unknown
  costUsd: number | null
  startedAt: string | null
  endedAt: string | null
  firstTokenAt: string | null
  state: string
  text: string
  messages: readonly TestMessage[]
  toolCalls: readonly TestCall[]
}
interface TestSession {
  turns: readonly TestTurn[]
  costUsd: number | null
  usage: unknown
  mode: string
  state: string
  members: readonly unknown[]
  streamError: unknown
  refused: readonly ParseError[]
  sessionSkills: unknown
  skills: readonly { enabled: boolean }[]
  upsert(raw: unknown): void
  receive(raw: unknown): void
  toolCall(id: string): TestCall | undefined
  approval(id: string): TestApproval | undefined
  onNotice(listener: (notice: TestNotice) => void): () => void
}
type ChatNotice = TestNotice

const sessionPath = '../../src/chat/session.ts'
const { ChatSession } = (await import(/* @vite-ignore */ sessionPath)) as {
  ChatSession: new (options: unknown) => TestSession
}

const connection: ChatConnection = {
  connect: (_sink: ChatSink) => () => undefined,
  send: () => Promise.resolve(),
}

function makeSession(): TestSession {
  return new ChatSession({
    id: 's1',
    user: { id: 'u1', name: 'Ann' },
    connection,
    skills: [
      { id: 'a', name: 'a', enabled: false },
      { id: 'b', name: 'b', enabled: true },
      { id: 'c', name: 'c', enabled: true, pinned: true },
    ],
  })
}

const at = '2026-12-04T00:00:00.000Z'
const envelope = { v: 1, session: 's1', seq: 0, at }

const resource = (
  type: string,
  id: string,
  attributes: Record<string, unknown>,
  relationships: Record<string, string> = {},
) => ({
  type,
  id,
  attributes,
  relationships: Object.fromEntries(
    Object.entries(relationships).map(([name, target]) => [
      name,
      { data: { type: name, id: target } },
    ]),
  ),
})

describe('ChatSession upsert', () => {
  it('ignores a resource that is not valid', () => {
    const session = makeSession()
    session.upsert(null)
    session.upsert({ id: 1, attributes: {} })
    session.upsert({ id: 'x', attributes: null })
    session.upsert(resource('other', 'x', {}))
    expect(session.turns).toEqual([])
  })

  it('applies a session resource and ignores one of another session', () => {
    const session = makeSession()
    session.upsert(resource('session', 'other', { costUsd: 9 }))
    expect(session.costUsd).toBeNull()
    session.upsert(
      resource('session', 's1', {
        mode: 'round-robin',
        state: 'paused',
        skills: { enabled: ['a', 'c'], disabled: ['b', 'c'] },
        usage: { input: 1, output: 2 },
        costUsd: 0.5,
      }),
    )
    expect(session.mode).toBe('round-robin')
    expect(session.state).toBe('paused')
    expect(session.costUsd).toBe(0.5)
    expect(session.usage).toEqual({ input: 1, output: 2 })
    expect(session.sessionSkills).toEqual({ enabled: ['a', 'c'], disabled: ['b', 'c'] })
    expect(session.skills.map(skill => skill.enabled)).toEqual([true, false, true])
  })

  it('keeps a session resource with no fields as it is', () => {
    const session = makeSession()
    session.upsert(resource('session', 's1', { mode: 5, state: 5, skills: 5 }))
    expect(session.mode).toBe('strict')
    expect(session.usage).toBeNull()
  })

  it('applies a turn resource', () => {
    const session = makeSession()
    session.upsert(
      resource('turn', 't1', {
        author: 'user',
        authorId: 'u1',
        usage: { input: 3, output: 4 },
        costUsd: 1,
        startedAt: at,
        endedAt: at,
        state: 'done',
      }),
    )
    const turn = session.turns[0]!
    expect(turn.author).toBe('user')
    expect(turn.authorId).toBe('u1')
    expect(turn.usage).toEqual({ input: 3, output: 4 })
    expect(turn.costUsd).toBe(1)
    expect(turn.startedAt).toBe(at)
    expect(turn.endedAt).toBe(at)
    expect(turn.state).toBe('done')
  })

  it('keeps the defaults of a turn when the fields are wrong', () => {
    const session = makeSession()
    session.upsert(resource('turn', 't1', { author: 'robot', authorId: 1, usage: 1, state: 1 }))
    const turn = session.turns[0]!
    expect(turn.author).toBe('agent')
    expect(turn.authorId).toBe('')
    expect(turn.usage).toBeNull()
    expect(turn.state).toBe('pending')
  })

  it('applies a message resource', () => {
    const session = makeSession()
    const parts = [{ type: 'text', text: 'Hi' }]
    session.upsert(resource('message', 'm1', { role: 'user', parts }, { turn: 't1' }))
    session.upsert(resource('message', 'm2', { role: 'x', parts }, { turn: 't1' }))
    session.upsert(resource('message', 'm3', { role: 'user', parts }))
    session.upsert(resource('message', 'm4', { role: 'user' }, { turn: 't1' }))
    const messages = session.turns[0]!.messages
    expect(messages.map(message => [message.id, message.role, message.text])).toEqual([
      ['m1', 'user', 'Hi'],
      ['m2', 'assistant', 'Hi'],
    ])
  })

  it('applies a tool call resource', () => {
    const session = makeSession()
    session.upsert(
      resource(
        'tool-call',
        'c1',
        {
          name: 'search',
          arguments: { q: 'x' },
          result: { ok: 1 },
          trimmed: true,
          outputHandle: 'h1',
          state: 'failed',
          error: 'Broken',
        },
        { turn: 't1' },
      ),
    )
    const call = session.toolCall('c1')!
    expect(call.name).toBe('search')
    expect(call.arguments).toEqual({ q: 'x' })
    expect(call.result).toEqual({ ok: 1 })
    expect(call.trimmed).toBe(true)
    expect(call.outputHandle).toBe('h1')
    expect(call.state).toBe('failed')
    expect(call.reason).toBe('Broken')
    expect(session.turns[0]!.toolCalls).toEqual([call])
  })

  it('resets the flags of a tool call that has none', () => {
    const session = makeSession()
    session.upsert(resource('tool-call', 'c1', { name: 5, arguments: 5, error: 5 }))
    const call = session.toolCall('c1')!
    expect(call.name).toBe('')
    expect(call.trimmed).toBe(false)
    expect(call.outputHandle).toBeNull()
    expect(call.reason).toBeNull()
  })

  it('applies an approval resource', () => {
    const session = makeSession()
    session.upsert(
      resource(
        'approval',
        'p1',
        { kind: 'choice', prompt: 'Pick', options: ['a', 1, 'b'], state: 'answered' },
        { turn: 't1', toolCall: 'c1' },
      ),
    )
    const approval = session.approval('p1')!
    expect(approval.kind).toBe('choice')
    expect(approval.prompt).toBe('Pick')
    expect(approval.options).toEqual(['a', 'b'])
    expect(approval.toolCallId).toBe('c1')
    expect(approval.state).not.toBe('pending')
  })

  it('keeps the defaults of an approval when the fields are wrong', () => {
    const session = makeSession()
    session.upsert(resource('approval', 'p1', { kind: 'x', prompt: 1, options: 1 }))
    const approval = session.approval('p1')!
    expect(approval.kind).toBe('approval')
    expect(approval.prompt).toBe('')
    expect(approval.options).toEqual([])
    expect(approval.toolCallId).toBeNull()
  })
})

describe('ChatSession receive', () => {
  it('refuses an event that is not valid and one of another session', () => {
    const session = makeSession()
    session.receive({ nonsense: true })
    session.receive({ ...envelope, session: 's2', type: 'error', code: 'x', message: 'm' })
    expect(session.refused.map(error => error.code)).toEqual(['invalid-event', 'invalid-event'])
    expect(session.refused[1]!.path).toBe('session')
    expect(session.streamError).toBeNull()
  })

  it('appends streamed text and keeps the first times', () => {
    const session = makeSession()
    const delta = (text: string, time: string) =>
      session.receive({
        ...envelope,
        at: time,
        type: 'token.delta',
        turn: 't1',
        message: 'm1',
        text,
      })
    delta('Hel', '2026-12-04T00:00:01.000Z')
    delta('lo', '2026-12-04T00:00:02.000Z')
    const turn = session.turns[0]!
    expect(turn.text).toBe('Hello')
    expect(turn.startedAt).toBe('2026-12-04T00:00:01.000Z')
    expect(turn.firstTokenAt).toBe('2026-12-04T00:00:01.000Z')
  })

  it('applies a machine event of the session, of a turn and of a tool call', () => {
    const session = makeSession()
    const machine = (name: string, id: string, event: string, args: unknown[], time = at) =>
      session.receive({ ...envelope, at: time, type: 'machine', machine: name, id, event, args })
    machine('session', 's1', 'pause', [])
    expect(session.state).toBe('paused')
    machine('turn', 't1', 'stream', [])
    machine('turn', 't1', 'finish', [], '2026-12-04T00:00:05.000Z')
    machine('turn', 't1', 'finish', [], '2026-12-04T00:00:09.000Z')
    const turn = session.turns[0]!
    expect(turn.startedAt).toBe(at)
    expect(turn.endedAt).toBe('2026-12-04T00:00:05.000Z')
    machine('tool-call', 'c1', 'requestApproval', [], '2026-12-04T00:00:01.000Z')
    machine('tool-call', 'c1', 'approve', [], '2026-12-04T00:00:02.000Z')
    const call = session.toolCall('c1')!
    expect(call.startedAt).toBe('2026-12-04T00:00:02.000Z')
    machine('tool-call', 'c1', 'succeed', [], '2026-12-04T00:00:03.000Z')
    machine('tool-call', 'c1', 'succeed', [], '2026-12-04T00:00:04.000Z')
    expect(call.endedAt).toBe('2026-12-04T00:00:03.000Z')
    expect(call.state).toBe('succeeded')
  })

  it('keeps the first start of a tool call that no run or approve event started', () => {
    const session = makeSession()
    const machine = (event: string, time: string) =>
      session.receive({
        ...envelope,
        at: time,
        type: 'machine',
        machine: 'tool-call',
        id: 'c1',
        event,
        args: [],
      })
    machine('requestApproval', '2026-12-04T00:00:01.000Z')
    machine('deny', '2026-12-04T00:00:02.000Z')
    expect(session.toolCall('c1')!.startedAt).toBe('2026-12-04T00:00:01.000Z')
  })

  it('records a tool call, the presence, an error and a notification', () => {
    const session = makeSession()
    const notices: ChatNotice[] = []
    session.onNotice(notice => notices.push(notice))
    session.receive({
      ...envelope,
      type: 'tool.call',
      toolCall: 'c1',
      turn: 't1',
      name: 'search',
      arguments: { q: 1 },
    })
    expect(session.toolCall('c1')!.name).toBe('search')
    expect(session.toolCall('c1')!.arguments).toEqual({ q: 1 })
    session.receive({
      ...envelope,
      type: 'presence',
      members: [{ id: 'u1', kind: 'user' }],
      holder: null,
    })
    expect(session.members).toEqual([{ id: 'u1', kind: 'user' }])
    session.receive({ ...envelope, type: 'error', code: 'boom', message: 'Broken' })
    expect(session.streamError).toEqual({ code: 'boom', message: 'Broken' })
    session.receive({ ...envelope, type: 'notification', kind: 'run-done', title: 'Done' })
    session.receive({
      ...envelope,
      type: 'notification',
      kind: 'error',
      title: 'Bad',
      turn: 't1',
      toolCall: 'c1',
    })
    expect(notices).toEqual([
      { kind: 'run-done', title: 'Done' },
      { kind: 'error', title: 'Bad', turn: 't1', toolCall: 'c1' },
    ])
  })
})

import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@foreman-ts/protocol'
import { chatReducer, initialChat } from '../src/chat-view.ts'
import type { ChatAction, ChatState } from '../src/chat-view.ts'
import type { ApiRecord } from '../src/index.ts'

const base = { v: 1, session: 's1', seq: 0, at: '2026-12-04T00:00:00.000Z' } as const

const event = (fields: Record<string, unknown>): ChatAction => ({
  type: 'event',
  event: { ...base, ...fields } as SessionEvent,
})

const record = (
  type: string,
  id: string,
  attributes: ApiRecord['attributes'],
  relationships?: ApiRecord['relationships'],
): ChatAction => ({
  type: 'record',
  record: { type, id, attributes, ...(relationships === undefined ? {} : { relationships }) },
})

const run = (actions: ChatAction[], state: ChatState = initialChat({ a1: 'Helper' })) =>
  actions.reduce(chatReducer, state)

describe('the chat view model', () => {
  it('adds the user text, and the streamed text of the agent of the turn', () => {
    const state = run([
      { type: 'user', text: 'Hi' },
      record('turn', 't1', { author: 'agent', authorId: 'a1', state: 'pending' }),
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'stream', args: [] }),
      event({ type: 'token.delta', turn: 't1', message: 'm1', text: 'Hel' }),
      event({ type: 'token.delta', turn: 't1', message: 'm1', text: 'lo' }),
    ])
    expect(state.lines).toEqual([
      { kind: 'user', text: 'Hi' },
      { kind: 'agent', turn: 't1', name: 'Helper', text: 'Hello' },
    ])
    expect(state.current).toBe('t1')
  })

  it('shows each tool call with its state, and the pending approval', () => {
    const state = run([
      record('tool-call', 'c1', {
        name: 'delete_file',
        arguments: { path: 'a' },
        state: 'proposed',
      }),
      record('tool-call', 'c1', {
        name: 'delete_file',
        arguments: { path: 'a' },
        state: 'awaitingApproval',
      }),
      record(
        'approval',
        'p1',
        { state: 'pending', prompt: 'Run the tool delete_file?' },
        { toolCall: { data: { type: 'tool-call', id: 'c1' } } },
      ),
    ])
    expect(state.lines).toEqual([
      {
        kind: 'tool',
        id: 'c1',
        name: 'delete_file',
        arguments: '{"path":"a"}',
        state: 'awaitingApproval',
      },
    ])
    expect(state.approval).toEqual({
      id: 'p1',
      prompt: 'Run the tool delete_file?',
      arguments: '{"path":"a"}',
    })
    const answered = run(
      [record('approval', 'p1', { state: 'answered', prompt: 'Run the tool delete_file?' })],
      state,
    )
    expect(answered.approval).toBeNull()
  })

  it('shows the thinking text of an assistant message before the text of its turn', () => {
    const state = run([
      event({ type: 'token.delta', turn: 't1', message: 'm1', text: 'Four.' }),
      record(
        'message',
        'm1',
        {
          role: 'assistant',
          parts: [
            { type: 'thinking', text: 'Two and two.', signature: null },
            { type: 'text', text: 'Four.' },
          ],
        },
        { turn: { data: { type: 'turn', id: 't1' } } },
      ),
    ])
    expect(state.lines.map(line => line.kind)).toEqual(['thinking', 'agent'])
    expect(state.lines[0]).toEqual({ kind: 'thinking', id: 'm1', text: 'Two and two.' })
  })

  it('ends the current turn, with a line for a stop or a failure', () => {
    const start = run([
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'stream', args: [] }),
    ])
    const stopped = run(
      [event({ type: 'machine', machine: 'turn', id: 't1', event: 'cancel', args: [] })],
      start,
    )
    expect(stopped.current).toBeNull()
    expect(stopped.lines.at(-1)).toEqual({ kind: 'notice', text: 'The turn stopped.' })
    const failed = run(
      [event({ type: 'machine', machine: 'turn', id: 't1', event: 'fail', args: ['No model.'] })],
      start,
    )
    expect(failed.lines.at(-1)).toEqual({ kind: 'notice', text: 'The turn failed: No model.' })
  })

  it('makes the next turn of a multi-agent turn the current turn', () => {
    const state = run([
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'stream', args: [] }),
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'finish', args: [] }),
      event({ type: 'machine', machine: 'turn', id: 't2', event: 'stream', args: [] }),
    ])
    expect(state.current).toBe('t2')
  })

  it('keeps the members of the presence event', () => {
    const state = run([
      event({
        type: 'presence',
        members: [
          { id: 'joe', kind: 'user', name: 'Joe' },
          { id: 'a1', kind: 'agent', name: 'Helper' },
        ],
        holder: null,
      }),
    ])
    expect(state.members).toEqual(['Joe', 'Helper'])
  })

  it('adds a notice', () => {
    expect(run([{ type: 'notice', text: 'The server is busy.' }]).lines).toEqual([
      { kind: 'notice', text: 'The server is busy.' },
    ])
  })

  const tool = (id: string, name: string) =>
    record('tool-call', id, { name, arguments: { id }, state: 'running' })
  const thought = (id: string, turn: string, text: string) =>
    record(
      'message',
      id,
      { role: 'assistant', parts: [{ type: 'thinking', text }] },
      { turn: { data: { type: 'turn', id: turn } } },
    )
  const token = (turn: string, text: string) =>
    event({ type: 'token.delta', turn, message: 'm', text })

  it('changes only the line of the tool call that changed', () => {
    const state = run([tool('c1', 'one'), tool('c2', 'two'), record('tool-call', 'c2', {})])
    expect(state.lines).toEqual([
      { kind: 'tool', id: 'c1', name: 'one', arguments: '{"id":"c1"}', state: 'running' },
      { kind: 'tool', id: 'c2', name: 'undefined', arguments: '{}', state: 'undefined' },
    ])
  })

  it('keeps a thinking line and a tool line that have the same id', () => {
    const state = run([thought('x', 't1', 'Hm.'), tool('x', 'one'), thought('x', 't1', 'Aha.')])
    expect(state.lines.map(line => line.kind)).toEqual(['thinking', 'tool'])
    expect(state.lines[0]).toEqual({ kind: 'thinking', id: 'x', text: 'Aha.' })
  })

  it('puts the thinking text before the answer of its own turn, or at the end', () => {
    const state = run([
      token('t1', 'One.'),
      token('t2', 'Two.'),
      thought('m2', 't2', 'Second.'),
      thought('m3', 't3', 'Third.'),
    ])
    expect(state.lines.map(line => ('text' in line ? line.text : ''))).toEqual([
      'One.',
      'Second.',
      'Two.',
      'Third.',
    ])
  })

  it('starts a line for each turn, with the name of its agent', () => {
    const author = (id: string, attributes: ApiRecord['attributes']) =>
      record('turn', id, attributes)
    const state = run([
      author('t1', { author: 'agent', authorId: 'a1' }),
      author('t2', { author: 'agent', authorId: 'unknown' }),
      author('t3', { author: 'user', authorId: 'a1' }),
      author('t4', { author: 'agent', authorId: 4 }),
      ...['t1', 't2', 't3', 't4'].map(id => token(id, id)),
    ])
    expect(state.authors).toEqual({ t1: 'a1', t2: 'unknown' })
    expect(state.lines.map(line => (line.kind === 'agent' ? line.name : ''))).toEqual([
      'Helper',
      'Agent',
      'Agent',
      'Agent',
    ])
    expect(state.current).toBe('t4')
  })

  it('takes only the thinking parts of an assistant message', () => {
    const start = initialChat()
    const message = (attributes: ApiRecord['attributes']) => record('message', 'm1', attributes)
    const thinking = { type: 'thinking', text: 'Hm.' }
    const others: ApiRecord['attributes'][] = [
      { role: 'user', parts: [thinking] },
      { role: 'assistant', parts: 'x' },
      { role: 'assistant', parts: [null, 'x', [thinking], { type: 'text', text: 'A' }] },
      { role: 'assistant', parts: [{ type: 'thinking' }, { type: 'thinking', text: '' }] },
    ]
    for (const attributes of others) expect(run([message(attributes)], start)).toBe(start)
    const two = run([message({ role: 'assistant', parts: [thinking, thinking] })], start)
    expect(two.lines).toEqual([{ kind: 'thinking', id: 'm1', text: 'Hm.\nHm.' }])
  })

  it('shows a pending approval with no prompt, no tool call or another tool call', () => {
    const pending = (data?: ApiRecord['relationships']) =>
      record('approval', 'p1', { state: 'pending' }, data)
    const empty = { id: 'p1', prompt: 'Approve?', arguments: '' }
    const relationships: ApiRecord['relationships'][] = [
      undefined,
      {},
      { toolCall: { data: null } },
      { toolCall: { data: [{ type: 'tool-call', id: 'c1' }] } },
      { toolCall: { data: { type: 'tool-call', id: 'c9' } } },
    ]
    for (const data of relationships)
      expect(run([tool('c1', 'one'), pending(data)]).approval).toEqual(empty)
    // The answer of another approval does not hide this one.
    const state = run([pending(), record('approval', 'p2', { state: 'answered' })])
    expect(state.approval).toEqual(empty)
  })

  it('ignores the events and the records that the chat does not show', () => {
    const start = run([event({ type: 'machine', machine: 'turn', id: 't1', event: 'stream' })])
    for (const action of [
      event({ type: 'machine', machine: 'session', id: 's1', event: 'fail', args: [] }),
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'queue', args: [] }),
      event({ type: 'tool.result', toolCall: 'c1', ok: true, result: null }),
      record('session', 's1', {}),
    ])
      expect(run([action], start)).toBe(start)
  })

  it('ends another turn with no change of the current turn, and tells a missing reason', () => {
    const start = run([
      event({ type: 'machine', machine: 'turn', id: 't1', event: 'stream', args: [] }),
    ])
    const end = (name: string, id = 't2') =>
      run([event({ type: 'machine', machine: 'turn', id, event: name, args: [] })], start)
    expect(end('finish')).toEqual(start)
    expect(end('finish', 't1')).toEqual({ ...start, current: null })
    expect(end('fail').lines).toEqual([{ kind: 'notice', text: 'The turn failed: no reason' }])
  })

  it('shows an error event, and the id of a member that has no name', () => {
    const state = run([
      event({ type: 'error', code: 'x', message: 'The server is busy.' }),
      event({ type: 'presence', members: [{ id: 'joe', kind: 'user' }], holder: null }),
    ])
    expect(state.lines).toEqual([{ kind: 'notice', text: 'The server is busy.' }])
    expect(state.members).toEqual(['joe'])
  })
})

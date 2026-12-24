import { describe, expect, it } from 'vitest'
import { CLIENT_EVENT_TYPES, SERVER_EVENT_TYPES, parseEvent } from '../src/index.ts'
import type { SessionEvent } from '../src/index.ts'

const envelope = { v: 1, session: 's1', seq: 7, at: '2026-12-03T10:00:00.000Z' } as const

const delta: SessionEvent = {
  ...envelope,
  type: 'token.delta',
  turn: 't1',
  message: 'm1',
  text: 'Hello',
}

describe('parseEvent', () => {
  it('names the event types of each side', () => {
    expect(SERVER_EVENT_TYPES).toEqual([
      'token.delta',
      'machine',
      'tool.call',
      'presence',
      'notification',
      'error',
      'tool.resume',
    ])
    expect(CLIENT_EVENT_TYPES).toEqual(['tool.result'])
  })

  it('accepts an event as an object or as JSON text', () => {
    expect(parseEvent(delta)).toEqual({ ok: true, event: delta })
    expect(parseEvent(JSON.stringify(delta))).toEqual({ ok: true, event: delta })
  })

  it('accepts each kind of event', () => {
    const events: SessionEvent[] = [
      { ...envelope, type: 'machine', machine: 'turn', id: 't1', event: 'stream', args: [] },
      {
        ...envelope,
        type: 'machine',
        machine: 'session',
        id: 's1',
        event: 'submit',
        args: [['agent-a']],
      },
      {
        ...envelope,
        type: 'tool.call',
        toolCall: 'c1',
        turn: 't1',
        name: 'getWeather',
        arguments: { city: 'Halifax' },
      },
      { ...envelope, type: 'tool.result', toolCall: 'c1', ok: true, result: { tempC: 4 } },
      {
        ...envelope,
        type: 'tool.result',
        toolCall: 'c1',
        ok: false,
        error: { message: 'No network' },
      },
      {
        ...envelope,
        type: 'presence',
        members: [
          { id: 'u1', kind: 'user', name: 'Ada' },
          { id: 'agent-a', kind: 'agent' },
        ],
        holder: 'agent-a',
      },
      { ...envelope, type: 'presence', members: [], holder: null },
      {
        ...envelope,
        type: 'notification',
        kind: 'approval-needed',
        title: 'Approve the tool call',
        turn: 't1',
        toolCall: 'c1',
      },
      { ...envelope, type: 'notification', kind: 'run-done', title: 'The run is done' },
      { ...envelope, type: 'error', code: 'rate-limited', message: 'Too many requests' },
      {
        ...envelope,
        type: 'tool.resume',
        toolCall: 'c1',
        turn: 't1',
        approval: 'ap1',
        approved: true,
      },
      {
        ...envelope,
        type: 'tool.resume',
        toolCall: 'c1',
        turn: 't1',
        approval: 'ap1',
        approved: false,
        reason: 'The user denied the tool call.',
      },
    ]
    for (const event of events) expect(parseEvent(event)).toEqual({ ok: true, event })
  })

  it('drops the fields that the protocol does not know', () => {
    expect(parseEvent({ ...delta, extra: 'x' })).toEqual({ ok: true, event: delta })
  })

  it('refuses a tool.resume with no answer, and a tool.resume from a client', () => {
    const resume = {
      ...envelope,
      type: 'tool.resume',
      toolCall: 'c1',
      turn: 't1',
      approval: 'ap1',
      approved: true,
    }
    expect(parseEvent({ ...resume, approved: 'yes' })).toMatchObject({
      ok: false,
      error: { path: 'approved', message: 'must be a boolean' },
    })
    expect(parseEvent({ ...resume, approval: '' })).toMatchObject({
      ok: false,
      error: { path: 'approval', message: 'must be a name' },
    })
    expect(parseEvent({ ...resume, reason: 3 })).toMatchObject({
      ok: false,
      error: { path: 'reason', message: 'must be a string' },
    })
    expect(parseEvent(resume, { from: 'client' })).toMatchObject({
      ok: false,
      error: { path: 'type', message: 'a client cannot send tool.resume' },
    })
  })

  it('refuses an event of the other side when `from` is given', () => {
    const result = parseEvent(delta, { from: 'client' })
    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid-event', path: 'type', message: 'a client cannot send token.delta' },
    })
    expect(parseEvent(delta, { from: 'server' }).ok).toBe(true)
  })

  it('refuses input that is not an event, with the path of the wrong field', () => {
    const cases: [unknown, string, string][] = [
      ['{', '', 'is not JSON'],
      [[], '', 'must be an object'],
      [{ ...delta, v: 2 }, 'v', 'must be 1'],
      [{ ...delta, type: 'nope' }, 'type', 'is not an event type'],
      [{ ...delta, seq: -1 }, 'seq', 'must be a whole number, 0 or more'],
      [{ ...delta, at: 'yesterday' }, 'at', 'must be an ISO 8601 time'],
      [{ ...delta, text: 3 }, 'text', 'must be a string'],
      [{ ...delta, session: '' }, 'session', 'must be a name'],
      [
        { ...envelope, type: 'machine', machine: 'robot', id: 'x', event: 'go', args: [] },
        'machine',
        'must be one of session, turn, tool-call',
      ],
      [
        { ...envelope, type: 'machine', machine: 'turn', id: 't1', event: 'explode', args: [] },
        'event',
        'turn has no event explode',
      ],
      [
        { ...envelope, type: 'machine', machine: 'turn', id: 't1', event: 'fail', args: [] },
        'args',
        'fail takes 1 arguments, not 0',
      ],
      [
        { ...envelope, type: 'tool.call', toolCall: 'c', turn: 't', name: 'x', arguments: [] },
        'arguments',
        'must be an object',
      ],
      [
        { ...envelope, type: 'tool.result', toolCall: 'c', ok: false },
        'error',
        'must be an object',
      ],
      [
        { ...envelope, type: 'presence', members: [{ id: 'u', kind: 'cat' }], holder: null },
        'members[0].kind',
        'must be one of user, agent',
      ],
      [
        { ...envelope, type: 'notification', kind: 'party', title: 'x' },
        'kind',
        'must be one of run-done, approval-needed, error',
      ],
    ]
    for (const [input, path, message] of cases) {
      expect(parseEvent(input)).toEqual({
        ok: false,
        error: { code: 'invalid-event', path, message },
      })
    }
  })

  it('refuses a value that is not JSON data', () => {
    const result = parseEvent({
      ...envelope,
      type: 'tool.result',
      toolCall: 'c',
      ok: true,
      result: { when: new Date(0) },
    })
    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid-event', path: 'result.when', message: 'must be JSON data' },
    })
  })

  it('applies the limits: size, depth and name length', () => {
    const big = JSON.stringify({ ...delta, text: 'x'.repeat(2048) })
    expect(parseEvent(big, { limits: { maxEventBytes: 1024 } })).toEqual({
      ok: false,
      error: { code: 'too-large', path: '', message: 'is larger than 1024 bytes' },
    })
    let deep: unknown = 'leaf'
    for (let i = 0; i < 40; i++) deep = { deep }
    const nested = { ...envelope, type: 'tool.result', toolCall: 'c', ok: true, result: deep }
    const result = parseEvent(nested)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error.message).toBe('is nested deeper than 32 levels')
    expect(parseEvent({ ...delta, turn: 'x'.repeat(300) })).toEqual({
      ok: false,
      error: { code: 'invalid-event', path: 'turn', message: 'must be a name' },
    })
  })

  it('applies the size limit to the bytes of the text, and to an object as JSON text', () => {
    const text = JSON.stringify({ ...delta, text: 'é' })
    const bytes = new TextEncoder().encode(text).length
    expect(bytes).toBe(text.length + 1)
    for (const input of [text, JSON.parse(text) as unknown]) {
      expect(parseEvent(input, { limits: { maxEventBytes: bytes } }).ok).toBe(true)
      expect(parseEvent(input, { limits: { maxEventBytes: bytes - 1 } })).toEqual({
        ok: false,
        error: {
          code: 'too-large',
          path: '',
          message: `is larger than ${bytes - 1} bytes`,
        },
      })
    }
    // Only the fields of the protocol count for an object.
    const wide = { ...(JSON.parse(text) as object), extra: 'x'.repeat(bytes) }
    expect(parseEvent(wide, { limits: { maxEventBytes: bytes } }).ok).toBe(true)
    expect(parseEvent(JSON.stringify(wide), { limits: { maxEventBytes: bytes } }).ok).toBe(false)
  })

  it('keeps each kind of JSON value, and refuses a number that is not finite', () => {
    const call = (value: unknown) =>
      parseEvent({
        ...envelope,
        type: 'tool.result',
        toolCall: 'c1',
        ok: true,
        result: value,
      })
    const result = { a: null, b: true, c: 'x', d: 1.5, e: [false, { f: [] }] }
    expect(call(result)).toMatchObject({ ok: true, event: { result } })
    for (const value of [NaN, Infinity, undefined, () => 1, new Date()])
      expect(call([value])).toMatchObject({
        ok: false,
        error: { path: 'result[0]', message: 'must be JSON data' },
      })
  })

  it('accepts a value at the depth limit', () => {
    const nested = (levels: number): unknown => (levels === 0 ? 1 : [nested(levels - 1)])
    const parse = (levels: number) =>
      parseEvent(
        { ...envelope, type: 'tool.result', toolCall: 'c1', ok: true, result: nested(levels) },
        { limits: { maxDepth: 5 } },
      )
    expect(parse(3).ok).toBe(true)
    expect(parse(4)).toMatchObject({
      ok: false,
      error: { message: 'is nested deeper than 5 levels' },
    })
  })

  it('throws the error of a getter: it is not a problem of the event', () => {
    const input = Object.defineProperty({ ...delta }, 'text', {
      enumerable: true,
      get: () => {
        throw new RangeError('broken getter')
      },
    })
    expect(() => parseEvent(input)).toThrow(RangeError)
  })

  it('does not read inherited fields, so a prototype key cannot pass as data', () => {
    const tricky = JSON.parse(
      '{"v":1,"session":"s","seq":0,"at":"2026-12-03T10:00:00Z","type":"tool.result","toolCall":"c","ok":true,"result":{"__proto__":{"admin":true}}}',
    ) as unknown
    const result = parseEvent(tricky)
    expect(result.ok).toBe(true)
    const parsed = result.ok ? result.event : undefined
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['admin']).toBeUndefined()
  })
})

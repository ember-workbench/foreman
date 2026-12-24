import { describe, expect, it } from 'vitest'
import {
  cacheHitRate,
  eventSummary,
  formatClock,
  formatDuration,
  formatPercent,
  formatUsd,
  sumUsage,
} from '../src/format.ts'

describe('formatDuration', () => {
  it('gives milliseconds below one second, then seconds, then minutes', () => {
    expect(formatDuration(0)).toBe('0 ms')
    expect(formatDuration(850)).toBe('850 ms')
    expect(formatDuration(1250)).toBe('1.3 s')
    expect(formatDuration(12_000)).toBe('12.0 s')
    expect(formatDuration(65_000)).toBe('1 min 5 s')
  })

  it('goes to the next unit when a duration rounds up to it', () => {
    expect(formatDuration(999.6)).toBe('1.0 s')
    expect(formatDuration(59_960)).toBe('1 min 0 s')
    expect(formatDuration(119_600)).toBe('2 min 0 s')
    expect(formatDuration(59_940)).toBe('59.9 s')
  })

  it('says when the duration is not known', () => {
    expect(formatDuration(null)).toBe('Not known')
  })
})

describe('formatUsd', () => {
  it('gives a cost in US dollars with two to four decimals', () => {
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(1.5)).toBe('$1.50')
    expect(formatUsd(0.012)).toBe('$0.012')
    expect(formatUsd(0.0042)).toBe('$0.0042')
    expect(formatUsd(0.00001)).toBe('<$0.0001')
  })
})

describe('formatClock', () => {
  it('gives the UTC time of an ISO time, with milliseconds', () => {
    expect(formatClock('2026-12-04T09:05:03.250Z')).toBe('09:05:03.250')
    expect(formatClock('not a time')).toBe('not a time')
  })
})

describe('cacheHitRate and formatPercent', () => {
  it('gives the part of the input tokens that the cache read', () => {
    expect(cacheHitRate({ inputTokens: 1000, cacheReadTokens: 250 })).toBe(0.25)
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0 })).toBe(null)
    expect(formatPercent(0.25)).toBe('25%')
    expect(formatPercent(0.333)).toBe('33%')
    expect(formatPercent(null)).toBe('None')
  })
})

describe('sumUsage', () => {
  it('adds the usage and the cost of the turns', () => {
    const totals = sumUsage([
      {
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 0 },
        costUsd: 0.01,
      },
      { usage: null, costUsd: null },
      {
        usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 40 },
        costUsd: 0.002,
      },
    ])
    expect(totals).toEqual({
      inputTokens: 150,
      outputTokens: 15,
      cacheReadTokens: 80,
      cacheWriteTokens: 40,
      costUsd: 0.012,
    })
  })

  it('reads a usage with no cache fields as zero', () => {
    const totals = sumUsage([{ usage: { inputTokens: 1, outputTokens: 2 }, costUsd: 0 }])
    expect(totals.cacheReadTokens).toBe(0)
    expect(totals.cacheWriteTokens).toBe(0)
  })
})

describe('eventSummary', () => {
  const base = { v: 1 as const, session: 's1', seq: 0, at: '2026-12-04T00:00:00.000Z' }

  it('gives a short text for each kind of event', () => {
    expect(
      eventSummary({
        ...base,
        type: 'tool.resume',
        toolCall: 'c1',
        turn: 'a1',
        approval: 'ap1',
        approved: false,
      }),
    ).toBe('c1: denied')
    expect(
      eventSummary({ ...base, type: 'token.delta', turn: 'a1', message: 'm', text: 'Hey' }),
    ).toBe('a1: 3 characters')
    expect(
      eventSummary({
        ...base,
        type: 'machine',
        machine: 'turn',
        id: 'a1',
        event: 'fail',
        args: ['Timeout'],
      }),
    ).toBe('turn a1: fail("Timeout")')
    expect(
      eventSummary({
        ...base,
        type: 'machine',
        machine: 'session',
        id: 's1',
        event: 'stop',
        args: [],
      }),
    ).toBe('session s1: stop')
    expect(
      eventSummary({
        ...base,
        type: 'tool.call',
        toolCall: 'c1',
        turn: 'a1',
        name: 'search',
        arguments: {},
      }),
    ).toBe('c1: search')
    expect(
      eventSummary({ ...base, type: 'tool.result', toolCall: 'c1', ok: true, result: 1 }),
    ).toBe('c1: ok')
    expect(
      eventSummary({
        ...base,
        type: 'tool.result',
        toolCall: 'c1',
        ok: false,
        error: { message: 'No' },
      }),
    ).toBe('c1: No')
    expect(
      eventSummary({
        ...base,
        type: 'presence',
        members: [{ id: 'ana', kind: 'user' }],
        holder: 'ana',
      }),
    ).toBe('1 member, holder ana')
    expect(eventSummary({ ...base, type: 'presence', members: [], holder: null })).toBe(
      '0 members, holder none',
    )
    expect(eventSummary({ ...base, type: 'notification', kind: 'run-done', title: 'Done' })).toBe(
      'run-done: Done',
    )
    expect(eventSummary({ ...base, type: 'error', code: 'lost', message: 'Gone' })).toBe(
      'lost: Gone',
    )
  })
})

import { describe, expect, it } from 'vitest'
import { interpolate, match } from '../src/index.ts'

describe('match', () => {
  it('matches equal values, and a subset of the fields of an object', () => {
    expect(match({ a: 1 }, { a: 1, b: 2 })).toEqual({ ok: true, captures: {} })
    expect(match([1, { x: 'y' }], [1, { x: 'y', z: 0 }]).ok).toBe(true)
  })

  it('gives the path and the reason of the first difference', () => {
    expect(match({ data: { id: '1' } }, { data: { id: '2' } })).toEqual({
      ok: false,
      path: 'data.id',
      message: 'expected "1", got "2"',
    })
    expect(match({ list: [1, 2] }, { list: [1] })).toEqual({
      ok: false,
      path: 'list',
      message: 'expected 2 items, got 1',
    })
    expect(match({ a: { b: 1 } }, { a: null })).toEqual({
      ok: false,
      path: 'a',
      message: 'expected an object, got null',
    })
    expect(match({ a: 1 }, {})).toEqual({ ok: false, path: 'a', message: 'is missing' })
  })

  it('has placeholders for values that the server chooses', () => {
    const actual = { id: 'x9', n: 3, at: '2026-12-03T10:00:00.000Z', t: 'application/json; x' }
    expect(
      match({ id: '$string', n: '$number', at: '$time', t: '$prefix:application/json' }, actual).ok,
    ).toBe(true)
    expect(match({ id: '$any' }, { id: null }).ok).toBe(true)
    expect(match({ n: '$digits' }, { n: '30' }).ok).toBe(true)
    expect(match({ n: '$digits' }, { n: '3.5' }).ok).toBe(false)
    expect(match({ id: '$number' }, actual)).toEqual({
      ok: false,
      path: 'id',
      message: 'expected a number, got "x9"',
    })
  })

  it('checks that a field is absent', () => {
    expect(match({ apiKey: '$absent' }, {}).ok).toBe(true)
    expect(match({ apiKey: '$absent' }, { apiKey: 'sk-1' })).toEqual({
      ok: false,
      path: 'apiKey',
      message: 'must be absent',
    })
  })

  it('captures a value, and a later step uses it', () => {
    const first = match({ data: { id: '$capture:session' } }, { data: { id: 's1' } })
    expect(first).toEqual({ ok: true, captures: { session: 's1' } })
    const captures = first.ok ? first.captures : {}
    expect(match({ id: '${session}' }, { id: 's1' }, captures).ok).toBe(true)
    expect(interpolate('/foreman/sessions/${session}', captures)).toBe('/foreman/sessions/s1')
    expect(interpolate({ data: { id: '${session}' } }, captures)).toEqual({ data: { id: 's1' } })
    expect(() => interpolate('${nope}', captures)).toThrow('no capture nope')
  })

  it('reads `$$` as a literal `$`', () => {
    expect(match({ price: '$$5' }, { price: '$5' }).ok).toBe(true)
  })
})

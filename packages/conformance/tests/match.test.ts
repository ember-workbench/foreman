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

  describe('deep values', () => {
    const nest = (depth: number, wrap: (inner: unknown) => unknown, leaf: unknown) => {
      let value = leaf
      for (let level = 0; level < depth; level++) value = wrap(value)
      return value
    }
    const inObject = (inner: unknown) => ({ a: inner })
    const inList = (inner: unknown) => [inner]

    // The old matcher failed at 5371 nested objects and 1757 nested lists (Node 24).
    it.each([
      ['objects', inObject, 6000],
      ['lists', inList, 2500],
    ])('matches %s nested deeper than the old limit', (_name, wrap, depth) => {
      const expected = nest(depth, wrap, '$capture:x')
      const actual = nest(depth, wrap, 'deep')
      expect(match(expected, actual)).toEqual({ ok: true, captures: { x: 'deep' } })
    })

    it('gives the path of a mismatch in a deep object', () => {
      const result = match(nest(6000, inObject, 1), nest(6000, inObject, 2))
      expect(result).toMatchObject({ ok: false, message: 'expected 1, got 2' })
      expect(result.ok === false && result.path).toBe(Array(6000).fill('a').join('.'))
    })
  })
})

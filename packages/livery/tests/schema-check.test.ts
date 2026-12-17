import { describe, expect, it } from 'vitest'
import type { JsonSchema } from '@foreman-ts/protocol'
import { checkSchema } from '../src/schema-check.ts'

const schema = (value: object): JsonSchema => value as JsonSchema

describe('checkSchema', () => {
  it('names each type with the right article', () => {
    const cases: [string, unknown][] = [
      ['an integer', 'x'],
      ['an array', {}],
      ['an object', []],
      ['a string', 1],
      ['a number', 'x'],
      ['a boolean', null],
      ['a null', 0],
    ]
    for (const [expected, value] of cases) {
      const type = expected.split(' ')[1] as string
      expect(checkSchema(schema({ type }), value)).toEqual([
        { path: '', message: `must be ${expected}` },
      ])
    }
  })

  it('accepts an integer for a number but not a fraction for an integer', () => {
    expect(checkSchema(schema({ type: 'number' }), 3)).toEqual([])
    expect(checkSchema(schema({ type: 'integer' }), 3)).toEqual([])
    expect(checkSchema(schema({ type: 'integer' }), 3.5)).toEqual([
      { path: '', message: 'must be an integer' },
    ])
    expect(checkSchema(schema({ type: 'number' }), 3.5)).toEqual([])
  })

  it('stops at a wrong type and does not check the other keywords', () => {
    expect(checkSchema(schema({ type: 'string', enum: ['a'], minLength: 4 }), 5)).toEqual([
      { path: '', message: 'must be a string' },
    ])
  })

  it('stops at a value that is not in the enum', () => {
    expect(checkSchema(schema({ enum: ['aa', 'bb'], minLength: 4 }), 'cc')).toEqual([
      { path: '', message: 'must be one of: aa, bb' },
    ])
    expect(checkSchema(schema({ enum: ['aa', 'bb'] }), 'bb')).toEqual([])
  })

  it('writes the plural of a minimum length', () => {
    expect(checkSchema(schema({ minLength: 1 }), '')).toEqual([
      { path: '', message: 'must have at least 1 character' },
    ])
    expect(checkSchema(schema({ minLength: 3 }), 'ab')).toEqual([
      { path: '', message: 'must have at least 3 characters' },
    ])
    expect(checkSchema(schema({ minLength: 2 }), 'ab')).toEqual([])
  })

  it('does not check the length or the format of a value that is not a string', () => {
    expect(checkSchema(schema({ minLength: 3, format: 'uri-reference' }), 1)).toEqual([])
  })

  it('reports the length problem and the format problem of one string', () => {
    expect(checkSchema(schema({ minLength: 9, format: 'uri-reference' }), 'a b')).toEqual([
      { path: '', message: 'must have at least 9 characters' },
      { path: '', message: 'must be a URI reference' },
    ])
  })

  it('ignores a format that it does not know', () => {
    expect(checkSchema(schema({ format: 'date' }), 'not a date')).toEqual([])
    expect(checkSchema(schema({}), 'a b')).toEqual([])
  })

  it('checks each item of an array with its index in the path', () => {
    const items = schema({ type: 'array', items: { type: 'string' } })
    expect(checkSchema(items, ['a', 1, 'c', null])).toEqual([
      { path: '/1', message: 'must be a string' },
      { path: '/3', message: 'must be a string' },
    ])
  })

  it('does not check the items when the keyword is not a schema or the value not an array', () => {
    expect(checkSchema(schema({ items: true }), [1])).toEqual([])
    expect(checkSchema(schema({ items: { type: 'string' } }), 'ab')).toEqual([])
  })

  it('reports each missing required key, with the key escaped in the path', () => {
    const required = schema({ type: 'object', required: ['a', 'b/c', 'd~e', 'f'] })
    expect(checkSchema(required, { f: 1 })).toEqual([
      { path: '/a', message: 'is required' },
      { path: '/b~1c', message: 'is required' },
      { path: '/d~0e', message: 'is required' },
    ])
  })

  it('refuses a key that is not known when additionalProperties is false', () => {
    const closed = schema({ properties: { a: {} }, additionalProperties: false })
    expect(checkSchema(closed, { a: 1, 'x/y': 2, z: 3 })).toEqual([
      { path: '/x~1y', message: 'is not a known field' },
      { path: '/z', message: 'is not a known field' },
    ])
  })

  it('checks a key that is not known against additionalProperties when it is a schema', () => {
    const open = schema({
      properties: { a: { type: 'number' } },
      additionalProperties: { type: 'string' },
    })
    expect(checkSchema(open, { a: 1, b: 'x', c: 2 })).toEqual([
      { path: '/c', message: 'must be a string' },
    ])
  })

  it('allows a key that is not known when additionalProperties is absent or true', () => {
    expect(checkSchema(schema({ properties: {} }), { a: 1 })).toEqual([])
    expect(checkSchema(schema({ additionalProperties: true }), { a: 1 })).toEqual([])
  })

  it('checks each known key that is present, in the order of the schema', () => {
    const known = schema({
      properties: { b: { type: 'string' }, a: { type: 'string' }, c: { type: 'string' }, d: true },
    })
    expect(checkSchema(known, { a: 1, b: 2, d: 3 })).toEqual([
      { path: '/b', message: 'must be a string' },
      { path: '/a', message: 'must be a string' },
    ])
  })

  it('reports the required keys, then the unknown keys, then the known keys', () => {
    const all = schema({
      required: ['r'],
      properties: { p: { type: 'string' } },
      additionalProperties: false,
    })
    expect(checkSchema(all, { p: 1, u: 1 })).toEqual([
      { path: '/r', message: 'is required' },
      { path: '/u', message: 'is not a known field' },
      { path: '/p', message: 'must be a string' },
    ])
  })

  it('goes into nested objects and arrays', () => {
    const nested = schema({
      properties: {
        list: { type: 'array', items: { properties: { n: { type: 'integer' } } } },
      },
    })
    expect(checkSchema(nested, { list: [{ n: 1 }, { n: 'x' }] })).toEqual([
      { path: '/list/1/n', message: 'must be an integer' },
    ])
  })

  it('does not check the keys of an array as an object', () => {
    expect(checkSchema(schema({ required: ['a'] }), [])).toEqual([])
  })
})

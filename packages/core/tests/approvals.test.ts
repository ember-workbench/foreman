import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@foreman-ts/protocol'
import { decideApproval } from '../src/index.ts'

describe('decideApproval', () => {
  it('uses the policy of the tool when it has no rules, and auto when it has no policy', () => {
    expect(decideApproval(undefined, {})).toEqual({ policy: 'auto' })
    expect(decideApproval('ask', {})).toEqual({ policy: 'ask' })
    expect(decideApproval({ policy: 'deny' }, {})).toEqual({ policy: 'deny' })
  })

  it('applies the strictest rule that matches the arguments', () => {
    const approval = {
      policy: 'auto' as const,
      rules: [
        { argument: 'path', prefix: '/etc/', policy: 'deny' as const },
        { argument: 'path', pattern: '\\.env$', policy: 'ask' as const },
        { argument: 'mode', oneOf: ['write', 'delete'], policy: 'ask' as const },
        { argument: 'options.force', equals: true, policy: 'deny' as const },
      ],
    }
    expect(decideApproval(approval, { path: '/home/a.txt' })).toEqual({ policy: 'auto' })
    expect(decideApproval(approval, { path: '/home/.env' })).toEqual({
      policy: 'ask',
      rule: 1,
    })
    expect(decideApproval(approval, { path: '/etc/.env' })).toEqual({ policy: 'deny', rule: 0 })
    expect(decideApproval(approval, { mode: 'delete' })).toEqual({ policy: 'ask', rule: 2 })
    expect(decideApproval(approval, { options: { force: true } })).toEqual({
      policy: 'deny',
      rule: 3,
    })
    expect(decideApproval(approval, { options: { force: false } })).toEqual({ policy: 'auto' })
  })

  it('can make a call safer than the default, and also less safe', () => {
    const approval = {
      policy: 'ask' as const,
      rules: [{ argument: 'query', pattern: '^SELECT ', policy: 'auto' as const }],
    }
    expect(decideApproval(approval, { query: 'SELECT 1' })).toEqual({ policy: 'auto', rule: 0 })
    expect(decideApproval(approval, { query: 'DROP TABLE x' })).toEqual({ policy: 'ask' })
  })

  it('compares structured values by their JSON', () => {
    const approval = {
      policy: 'auto' as const,
      rules: [{ argument: 'tags', equals: ['a', 'b'], policy: 'deny' as const }],
    }
    expect(decideApproval(approval, { tags: ['a', 'b'] }).policy).toBe('deny')
    expect(decideApproval(approval, { tags: ['b', 'a'] }).policy).toBe('auto')
  })

  it('compares objects without the order of their keys', () => {
    const approval = {
      policy: 'auto' as const,
      rules: [
        {
          argument: 'target',
          equals: { env: 'prod', at: [{ a: 1, b: 2 }] },
          policy: 'deny' as const,
        },
        { argument: 'target', oneOf: [{ x: 1, y: null }], policy: 'ask' as const },
      ],
    }
    const policy = (target: JsonValue) => decideApproval(approval, { target }).policy
    expect(policy({ at: [{ b: 2, a: 1 }], env: 'prod' })).toBe('deny')
    expect(policy({ y: null, x: 1 })).toBe('ask')
    expect(policy({ at: [{ a: 1, b: 3 }], env: 'prod' })).toBe('auto')
    expect(policy({ env: 'prod' })).toBe('auto')
  })

  it('does not match a pattern or a prefix against a value that is not a string', () => {
    const approval = {
      policy: 'auto' as const,
      rules: [
        { argument: 'n', pattern: '1', policy: 'deny' as const },
        { argument: 'n', prefix: '1', policy: 'deny' as const },
      ],
    }
    expect(decideApproval(approval, { n: 1 }).policy).toBe('auto')
  })
})

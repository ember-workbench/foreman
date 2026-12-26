import { describe, expect, it } from 'vitest'
import { ACTIONS } from '@foreman-ts/server'
import type { Principal } from '@foreman-ts/server'
import { RESOURCE_TYPES } from '@foreman-ts/protocol'
import { BENCHDOG_ACTIONS, BENCHDOG_KINDS, benchdogAuthorize } from '@foreman-ts/authz-benchdog'
import type {
  BenchdogAuthz,
  BenchdogDecision,
  BenchdogPrincipal,
  BenchdogResource,
} from '@foreman-ts/authz-benchdog'

const decide = (allow: boolean): BenchdogDecision => ({
  allow,
  reason: allow ? 'ALLOW' : 'NO_MATCH',
})

/** A fake Benchdog Authz: it records each question and gives one answer. */
class FakeAuthz implements BenchdogAuthz {
  readonly asked: [BenchdogPrincipal, string, BenchdogResource][] = []
  async can(principal: BenchdogPrincipal, action: string, resource: BenchdogResource) {
    this.asked.push([principal, action, resource])
    return decide(true)
  }
}

const alice: Principal = { id: 'alice', apiKey: 'k1', data: { roles: ['admin'], team: 'red' } }

describe('benchdogAuthorize', () => {
  it('asks Benchdog with the principal, the mapped action and the kind', async () => {
    const authz = new FakeAuthz()
    const authorize = benchdogAuthorize(authz)
    expect(await authorize(alice, 'list', { type: 'session' })).toBe(true)
    expect(await authorize(alice, 'send', { type: 'session', id: 's1' })).toBe(true)
    expect(await authorize(alice, 'delete', { type: 'tool-call', id: 'c1' })).toBe(true)
    expect(authz.asked).toEqual([
      [
        {
          id: 'alice',
          kind: 'user',
          roles: ['admin'],
          attributes: { roles: ['admin'], team: 'red' },
        },
        'read',
        { kind: 'session', attributes: {} },
      ],
      [
        expect.objectContaining({ id: 'alice' }),
        'update',
        { kind: 'session', id: 's1', attributes: {} },
      ],
      [
        expect.objectContaining({ id: 'alice' }),
        'delete',
        { kind: 'tool-call', id: 'c1', attributes: {} },
      ],
    ])
  })

  it('maps each Foreman action and each resource type by default', () => {
    expect(Object.keys(BENCHDOG_ACTIONS).sort()).toEqual([...ACTIONS].sort())
    expect(Object.keys(BENCHDOG_KINDS).sort()).toEqual([...RESOURCE_TYPES].sort())
    expect(BENCHDOG_ACTIONS).toEqual({
      list: 'read',
      read: 'read',
      create: 'create',
      update: 'update',
      delete: 'delete',
      join: 'read',
      send: 'update',
    })
    expect(Object.values(BENCHDOG_KINDS)).toEqual(Object.keys(BENCHDOG_KINDS))
  })

  it('refuses when the decision of Benchdog does not allow', async () => {
    const authz: BenchdogAuthz = { can: async (_principal, action) => decide(action === 'read') }
    const authorize = benchdogAuthorize(authz)
    expect(await authorize(alice, 'read', { type: 'tool' })).toBe(true)
    expect(await authorize(alice, 'create', { type: 'tool' })).toBe(false)
  })

  it('takes a changed mapping, and refuses an action or a type mapped to null', async () => {
    const authz = new FakeAuthz()
    const authorize = benchdogAuthorize(authz, {
      actions: { join: 'join', delete: null },
      kinds: { session: 'chat', budget: null },
      principal: ({ id }) => ({ id: `svc:${id}`, kind: 'service', roles: [], attributes: {} }),
    })
    expect(await authorize(alice, 'join', { type: 'session', id: 's1' })).toBe(true)
    expect(await authorize(alice, 'delete', { type: 'tool', id: 't' })).toBe(false)
    expect(await authorize(alice, 'read', { type: 'budget' })).toBe(false)
    expect(authz.asked).toEqual([
      [
        { id: 'svc:alice', kind: 'service', roles: [], attributes: {} },
        'join',
        { kind: 'chat', id: 's1', attributes: {} },
      ],
    ])
  })

  it('gives a principal with no roles when the principal data has none', async () => {
    const authz = new FakeAuthz()
    await benchdogAuthorize(authz)({ id: 'bob' }, 'read', { type: 'skill' })
    expect(authz.asked[0][0]).toEqual({ id: 'bob', kind: 'user', roles: [], attributes: {} })
  })

  it('refuses when Benchdog throws, and reports the error', async () => {
    const errors: unknown[] = []
    const authorize = benchdogAuthorize(
      {
        can: () => {
          throw new Error('down')
        },
      },
      { onError: error => errors.push(error) },
    )
    expect(await authorize(alice, 'read', { type: 'tool' })).toBe(false)
    expect(errors).toEqual([new Error('down')])
  })
})

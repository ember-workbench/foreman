// The adapter on the real `@benchdog-ts/authz` package, with its reference engine in process. It
// needs no network and no key.
import { describe, expect, it } from 'vitest'
import { MemoryGrantStore, createAuthz, memoryEngine } from '@benchdog-ts/authz'
import type { DecisionEvent, Policy } from '@benchdog-ts/authz'
import { ACTIONS } from '@foreman-ts/server'
import type { Principal } from '@foreman-ts/server'
import { benchdogAuthorize } from '@foreman-ts/authz-benchdog'

const policy: Policy = {
  roles: {
    admin: { permissions: ['*'] },
    reader: { permissions: ['session.read', 'tool-call.read'] },
    editor: { permissions: ['session.*'] },
  },
  rules: [
    {
      name: 'no-contractors',
      effect: 'deny',
      permissions: ['session.delete'],
      when: { eq: [{ ref: 'principal.attributes.team' }, 'contractors'] },
    },
  ],
}

const person = (id: string, ...roles: string[]): Principal => ({ id, data: { roles } })

describe('benchdogAuthorize on @benchdog-ts/authz', () => {
  it('allows what a role allows, and refuses the rest', async () => {
    const authorize = benchdogAuthorize(createAuthz({ engine: memoryEngine(policy) }))
    const reader = person('rita', 'reader')
    const allowed = []
    for (const action of ACTIONS)
      if (await authorize(reader, action, { type: 'session', id: 's1' })) allowed.push(action)
    expect(allowed).toEqual(['list', 'read', 'join'])
    expect(await authorize(reader, 'read', { type: 'tool-call', id: 'c1' })).toBe(true)
    expect(await authorize(reader, 'read', { type: 'budget', id: 'b1' })).toBe(false)
    expect(await authorize(person('nora'), 'read', { type: 'session', id: 's1' })).toBe(false)
    expect(await authorize(person('ada', 'admin'), 'delete', { type: 'budget' })).toBe(true)
  })

  it('gives Benchdog a full principal and a full resource', async () => {
    const events: DecisionEvent[] = []
    const authorize = benchdogAuthorize(
      createAuthz({ engine: memoryEngine(policy), onDecision: event => events.push(event) }),
    )
    await authorize(person('ada', 'admin'), 'send', { type: 'session', id: 's1' })
    await authorize({ id: 'bob' }, 'list', { type: 'mcp-server' })
    expect(events.map(({ principal, action, resource }) => [principal, action, resource])).toEqual([
      [
        { id: 'ada', kind: 'user', roles: ['admin'], attributes: { roles: ['admin'] } },
        'update',
        { kind: 'session', id: 's1', attributes: {} },
      ],
      [
        { id: 'bob', kind: 'user', roles: [], attributes: {} },
        'read',
        { kind: 'mcp-server', attributes: {} },
      ],
    ])
  })

  it('uses the attributes of the principal in a rule', async () => {
    const authorize = benchdogAuthorize(createAuthz({ engine: memoryEngine(policy) }))
    const editor = (team: string): Principal => ({ id: 'eve', data: { roles: ['editor'], team } })
    const session = { type: 'session', id: 's1' } as const
    expect(await authorize(editor('core'), 'delete', session)).toBe(true)
    expect(await authorize(editor('contractors'), 'delete', session)).toBe(false)
  })

  it('uses a stored grant for one session', async () => {
    const grants = new MemoryGrantStore()
    await grants.grant({
      subject: 'gus',
      role: 'reader',
      resource: { kind: 'session', id: 's1' },
    })
    const authorize = benchdogAuthorize(createAuthz({ engine: memoryEngine(policy), grants }))
    const gus = person('gus')
    expect(await authorize(gus, 'join', { type: 'session', id: 's1' })).toBe(true)
    expect(await authorize(gus, 'join', { type: 'session', id: 's2' })).toBe(false)
  })

  it('refuses and reports when the engine fails, because Benchdog does not throw', async () => {
    const errors: unknown[] = []
    const engine = memoryEngine(policy)
    const authz = createAuthz({
      engine: { ...engine, check: () => Promise.reject(new Error('down')) },
    })
    const authorize = benchdogAuthorize(authz, { onError: error => errors.push(error) })
    expect(await authorize(person('ada', 'admin'), 'read', { type: 'session' })).toBe(false)
    expect(errors).toEqual([new Error('Benchdog could not decide read on session.')])
  })
})

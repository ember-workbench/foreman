import { describe, expect, it } from 'vitest'
import { MEDIA_TYPE } from '@foreman-ts/protocol'
import { createForemanServer } from '@foreman-ts/server'
import type { Principal } from '@foreman-ts/server'
import { createAuthz, memoryEngine } from '@benchdog-ts/authz'
import { benchdogAuthorize } from '@foreman-ts/authz-benchdog'

const USERS: Record<string, Principal> = {
  admin: { id: 'admin', data: { roles: ['admin'] } },
  reader: { id: 'reader', data: { roles: ['reader'] } },
}

/** Benchdog Authz with two roles: an admin does each action, a reader only reads rules. */
const authz = createAuthz({
  engine: memoryEngine({
    roles: { admin: { permissions: ['*'] }, reader: { permissions: ['rule.read'] } },
    rules: [],
  }),
})

function server() {
  return createForemanServer({
    authenticate: token => USERS[token] ?? null,
    authorize: benchdogAuthorize(authz),
  })
}

async function send(
  s: ReturnType<typeof server>,
  method: string,
  path: string,
  token: string,
  body?: unknown,
) {
  const headers: Record<string, string> = { accept: MEDIA_TYPE, authorization: `Bearer ${token}` }
  if (body !== undefined) headers['content-type'] = MEDIA_TYPE
  const response = await s.fetch(
    new Request(`http://foreman.test${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  return { status: response.status, body: await response.text() }
}

const rule = { data: { type: 'rule', attributes: { name: 'brief', body: 'Be brief.' } } }

describe('a Node server with the Benchdog authorize hook', () => {
  it('allows each request of an admin', async () => {
    const s = server()
    expect((await send(s, 'POST', '/foreman/rules', 'admin', rule)).status).toBe(201)
    expect((await send(s, 'GET', '/foreman/rules', 'admin')).status).toBe(200)
  })

  it('allows a reader to list and read, and refuses a write with 403', async () => {
    const s = server()
    const created = await send(s, 'POST', '/foreman/rules', 'admin', rule)
    const id = (JSON.parse(created.body) as { data: { id: string } }).data.id
    expect((await send(s, 'GET', '/foreman/rules', 'reader')).status).toBe(200)
    expect((await send(s, 'GET', `/foreman/rules/${id}`, 'reader')).status).toBe(200)
    const refused = await send(s, 'POST', '/foreman/rules', 'reader', rule)
    expect(refused.status).toBe(403)
    expect(refused.body).toContain('forbidden')
    expect((await send(s, 'DELETE', `/foreman/rules/${id}`, 'reader')).status).toBe(403)
    expect((await send(s, 'DELETE', `/foreman/rules/${id}`, 'admin')).status).toBe(204)
  })
})

import { describe, expect, it } from 'vitest'
import { MEDIA_TYPE } from '@foreman-ts/protocol'
import type { Action, ActionResource, Principal } from '../src/index.ts'
import { idOf, send, testServer } from './helpers.ts'

const session = { data: { type: 'session', attributes: { mode: 'strict' } } }
const tool = (name: string) => ({ data: { type: 'tool', attributes: { name } } })

describe('the JSON:API of the Node server', () => {
  it('gives the versions with no token, as JSON', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/version', { token: null })
    expect(sent.status).toBe(200)
    expect(sent.headers.get('content-type')).toMatch(/^application\/json/)
    expect(sent.body).toEqual({ versions: [1] })
  })

  it('sends the version that it uses', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/sessions', {
      headers: { 'foreman-version': '2, 1' },
    })
    expect(sent.status).toBe(200)
    expect(sent.headers.get('foreman-version')).toBe('1')
  })

  it('refuses a version header that is not a list of versions', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/sessions', {
      headers: { 'foreman-version': 'one' },
    })
    expect(sent.status).toBe(400)
    expect(sent.body).toMatchObject({
      errors: [{ code: 'bad-request', source: { header: 'Foreman-Version' } }],
    })
  })

  it('refuses a request with no token, with a WWW-Authenticate header', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/tools', { token: null })
    expect(sent.status).toBe(401)
    expect(sent.headers.get('www-authenticate')).toBe('Bearer')
  })

  it('creates a resource with a Location header and a self link', async () => {
    const sent = await send(testServer(), 'POST', '/foreman/sessions', { body: session })
    expect(sent.status).toBe(201)
    expect(sent.headers.get('content-type')).toBe(MEDIA_TYPE)
    const id = idOf(sent)
    expect(sent.headers.get('location')).toBe(`/foreman/sessions/${id}`)
    expect(sent.body).toMatchObject({ data: { links: { self: `/foreman/sessions/${id}` } } })
  })

  it('lists the resources', async () => {
    const server = testServer()
    await send(server, 'POST', '/foreman/tools', { body: tool('a') })
    await send(server, 'POST', '/foreman/tools', { body: tool('b') })
    const sent = await send(server, 'GET', '/foreman/tools')
    expect(sent.status).toBe(200)
    expect(sent.body).toMatchObject({
      data: [{ attributes: { name: 'a' } }, { attributes: { name: 'b' } }],
    })
  })

  it('gives a list in pages, with the filters in the next link (ADR 0132, ADR 0196)', async () => {
    const server = testServer()
    for (const name of ['a', 'b', 'c'])
      await send(server, 'POST', '/foreman/tools', { body: tool(name) })
    const names = (sent: { body: unknown }) =>
      (sent.body as { data: { attributes: { name: string } }[] }).data.map(r => r.attributes.name)
    const first = await send(server, 'GET', '/foreman/tools?page%5Bsize%5D=2')
    expect(first.status).toBe(200)
    expect(names(first)).toEqual(['a', 'b'])
    const next = (first.body as { links: { next: string } }).links.next
    expect(next).toMatch(/^\/foreman\/tools\?page%5Bsize%5D=2&page%5Bafter%5D=/)
    const second = await send(server, 'GET', next)
    expect(names(second)).toEqual(['c'])
    expect(second.body).not.toHaveProperty('links')
    expect(names(await send(server, 'GET', '/foreman/tools?page%5Bafter%5D=unknown'))).toEqual([])
    expect(names(await send(server, 'GET', '/foreman/tools'))).toEqual(['a', 'b', 'c'])
  })

  it('refuses a page size that is not valid, with the parameter', async () => {
    const server = testServer()
    for (const size of ['0', '1001', 'x', '1.5']) {
      const sent = await send(server, 'GET', `/foreman/tools?page%5Bsize%5D=${size}`)
      expect(sent.status).toBe(400)
      expect(sent.body).toMatchObject({
        errors: [
          {
            code: 'bad-request',
            detail: 'page[size] must be a whole number from 1 to 1000.',
            source: { parameter: 'page[size]' },
          },
        ],
      })
    }
  })

  it('filters a list by a relationship', async () => {
    const server = testServer()
    const one = idOf(await send(server, 'POST', '/foreman/sessions', { body: session }))
    const two = idOf(await send(server, 'POST', '/foreman/sessions', { body: session }))
    for (const id of [one, two])
      await send(server, 'POST', '/foreman/turns', {
        body: {
          data: {
            type: 'turn',
            attributes: { author: 'user', authorId: 'alice' },
            relationships: { session: { data: { type: 'session', id } } },
          },
        },
      })
    const sent = await send(server, 'GET', `/foreman/turns?filter[session]=${one}`)
    expect(sent.body).toMatchObject({
      data: [{ relationships: { session: { data: { id: one } } } }],
    })
    expect((sent.body as { data: unknown[] }).data).toHaveLength(1)
  })

  it('refuses a body that is not JSON', async () => {
    const sent = await send(testServer(), 'POST', '/foreman/sessions', { body: '{nope' })
    expect(sent.status).toBe(400)
    expect(sent.body).toMatchObject({ errors: [{ code: 'bad-request' }] })
  })

  it('refuses a media type with parameters', async () => {
    const sent = await send(testServer(), 'POST', '/foreman/sessions', {
      body: session,
      headers: { 'content-type': `${MEDIA_TYPE}; charset=utf-8` },
    })
    expect(sent.status).toBe(415)
  })

  it('gives not-found for an unknown path', async () => {
    const sent = await send(testServer(), 'GET', '/foreman/nothing')
    expect(sent.status).toBe(404)
    expect(sent.body).toMatchObject({ errors: [{ code: 'not-found' }] })
  })

  it('deletes a resource, then gives not-found', async () => {
    const server = testServer()
    const id = idOf(await send(server, 'POST', '/foreman/tools', { body: tool('a') }))
    expect((await send(server, 'DELETE', `/foreman/tools/${id}`)).status).toBe(204)
    expect((await send(server, 'DELETE', `/foreman/tools/${id}`)).status).toBe(404)
    expect((await send(server, 'PATCH', `/foreman/tools/${id}`, { body: tool('b') })).status).toBe(
      404,
    )
  })

  it('refuses a provider with a secret', async () => {
    const sent = await send(testServer(), 'POST', '/foreman/providers', {
      body: {
        data: {
          type: 'provider',
          attributes: { name: 'P', kind: 'openai', apiKey: 'sk-1' },
        },
      },
    })
    expect(sent.status).toBe(422)
    expect(sent.body).toMatchObject({
      errors: [{ code: 'invalid', source: { pointer: '/data/attributes/apiKey' } }],
    })
  })

  it('does not let a client make a tool call or an approval', async () => {
    const server = testServer()
    const call = await send(server, 'POST', '/foreman/tool-calls', {
      body: { data: { type: 'tool-call', attributes: { name: 'x', arguments: {} } } },
    })
    // The attributes are the ones that the server gives, so only the type is wrong.
    const approval = await send(server, 'POST', '/foreman/approvals', {
      body: { data: { type: 'approval', attributes: { kind: 'approval', prompt: 'Run it?' } } },
    })
    for (const sent of [call, approval]) {
      expect(sent.status).toBe(422)
      expect(sent.body).toMatchObject({ errors: [{ source: { pointer: '/data/type' } }] })
    }
  })

  it('gives not-found for a relationship that the type does not have', async () => {
    const server = testServer()
    const id = idOf(await send(server, 'POST', '/foreman/sessions', { body: session }))
    expect((await send(server, 'GET', `/foreman/sessions/${id}/nothing`)).status).toBe(404)
    expect((await send(server, 'GET', `/foreman/sessions/missing/agents`)).status).toBe(404)
    expect((await send(server, 'GET', `/foreman/sessions/${id}/livery`)).body).toEqual({
      data: null,
    })
  })

  it('asks the authorize hook for the owner and each related resource', async () => {
    const asked: [Action, ActionResource][] = []
    const server = testServer({
      authorize: (_principal: Principal, action: Action, resource: ActionResource) => {
        asked.push([action, resource])
        return resource.type !== 'agent' || action !== 'read'
      },
    })
    const agent = idOf(
      await send(server, 'POST', '/foreman/agents', {
        body: { data: { type: 'agent', attributes: { name: 'A', kind: 'loop' } } },
      }),
    )
    const id = idOf(
      await send(server, 'POST', '/foreman/sessions', {
        body: {
          data: {
            ...session.data,
            relationships: { agents: { data: [{ type: 'agent', id: agent }] } },
          },
        },
      }),
    )
    asked.length = 0
    expect((await send(server, 'GET', `/foreman/sessions/${id}/agents`)).status).toBe(403)
    expect(asked).toEqual([
      ['read', { type: 'session', id }],
      ['read', { type: 'agent', id: agent }],
    ])
  })

  it('asks the authorize hook for each request, and gives 403 on a refusal', async () => {
    const asked: [string, Action, ActionResource][] = []
    const server = testServer({
      authorize: (principal: Principal, action: Action, resource: ActionResource) => {
        asked.push([principal.id, action, resource])
        return principal.id === 'alice' || action === 'list'
      },
    })
    const id = idOf(await send(server, 'POST', '/foreman/tools', { body: tool('a') }))
    await send(server, 'GET', `/foreman/tools/${id}`)
    expect((await send(server, 'GET', '/foreman/tools', { token: 'bob' })).status).toBe(200)
    const refused = await send(server, 'DELETE', `/foreman/tools/${id}`, { token: 'bob' })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ errors: [{ code: 'forbidden', status: '403' }] })
    expect(asked).toEqual([
      ['alice', 'create', { type: 'tool' }],
      ['alice', 'read', { type: 'tool', id }],
      ['bob', 'list', { type: 'tool' }],
      ['bob', 'delete', { type: 'tool', id }],
    ])
  })

  it('has a stricter rate limit on registry writes', async () => {
    const server = testServer({
      rateLimits: {
        perUser: { capacity: 100, refillPerSecond: 1 },
        registryWrites: { capacity: 1, refillPerSecond: 0.1 },
      },
    })
    expect((await send(server, 'POST', '/foreman/tools', { body: tool('a') })).status).toBe(201)
    const limited = await send(server, 'POST', '/foreman/tools', { body: tool('b') })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('10')
    expect(limited.body).toMatchObject({ errors: [{ code: 'rate-limited' }] })
    expect((await send(server, 'GET', '/foreman/tools')).status).toBe(200)
    expect((await send(server, 'POST', '/foreman/sessions', { body: session })).status).toBe(201)
  })

  it('limits each API key', async () => {
    const server = testServer({
      rateLimits: {
        perUser: { capacity: 100, refillPerSecond: 1 },
        perApiKey: { capacity: 1, refillPerSecond: 1 },
      },
    })
    expect((await send(server, 'GET', '/foreman/tools')).status).toBe(200)
    expect((await send(server, 'GET', '/foreman/tools')).status).toBe(429)
    expect((await send(server, 'GET', '/foreman/tools', { token: 'bob' })).status).toBe(200)
  })
})

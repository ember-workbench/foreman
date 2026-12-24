import { describe, expect, it } from 'vitest'
import { ApiError, ForemanApi } from '../src/index.ts'
import { BASE_URL, TOKEN, fetchOf, testServer } from './helpers.ts'

function apiOf(server = testServer(), token = TOKEN) {
  return new ForemanApi({ baseUrl: BASE_URL, token, fetch: fetchOf(server) })
}

describe('ForemanApi', () => {
  it('creates, lists, reads and deletes a resource over the JSON:API', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file', description: 'Reads a file.' })
    expect(tool).toMatchObject({ type: 'tool', attributes: { name: 'read_file' } })
    expect((await api.list('tool')).map(record => record.attributes['name'])).toEqual(['read_file'])
    expect(await api.get('tool', tool.id)).toMatchObject({ id: tool.id })
    await api.remove('tool', tool.id)
    expect(await api.get('tool', tool.id)).toBeNull()
  })

  it('updates the attributes of a resource', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file' })
    const changed = await api.update('tool', tool.id, { description: 'New.' })
    expect(changed.attributes['description']).toBe('New.')
  })

  it('sends relationships', async () => {
    const api = apiOf()
    const provider = await api.create('provider', { name: 'local', kind: 'ollama' })
    const agent = await api.create(
      'agent',
      { name: 'Helper', kind: 'loop' },
      { provider: { data: { type: 'provider', id: provider.id } } },
    )
    expect(agent.relationships?.['provider']).toEqual({
      data: { type: 'provider', id: provider.id },
    })
  })

  it('finds a resource by its id or by its name', async () => {
    const api = apiOf()
    const tool = await api.create('tool', { name: 'read_file' })
    expect((await api.find('tool', tool.id))?.id).toBe(tool.id)
    expect((await api.find('tool', 'read_file'))?.id).toBe(tool.id)
    expect(await api.find('tool', 'missing')).toBeNull()
  })

  it('gives an ApiError with the JSON:API errors of the server', async () => {
    const api = apiOf(testServer(), 'wrong')
    const error = await api.list('tool').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 401, code: 'unauthenticated' })
  })

  it('gives the pointer of an invalid attribute in the message', async () => {
    const api = apiOf()
    const error = await api
      .create('tool', { name: 'read_file', execution: 'nowhere' })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 422, code: 'invalid' })
    expect(String(error)).toContain('/data/attributes/execution')
  })

  it('names the server when no answer comes', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4000'), {
      code: 'ECONNREFUSED',
    })
    const failures: [unknown, string][] = [
      [new TypeError('fetch failed', { cause }), 'connect ECONNREFUSED 127.0.0.1:4000'],
      [new TypeError('Failed to parse URL'), 'Failed to parse URL'],
      ['gone', 'gone'],
    ]
    for (const [failure, reason] of failures) {
      const api = new ForemanApi({
        baseUrl: 'http://localhost:4000',
        fetch: () => Promise.reject(failure),
      })
      await expect(api.list('tool')).rejects.toThrow(
        `The CLI cannot reach the server http://localhost:4000: ${reason}`,
      )
    }
  })
})

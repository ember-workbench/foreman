import { describe, expect, it } from 'vitest'
import { MemoryRecordStore, REGISTRY_KINDS, Registry, ResourceError } from '../src/index.ts'

function registry() {
  let next = 0
  return new Registry({
    store: new MemoryRecordStore(),
    ids: () => `r${++next}`,
    clock: () => new Date('2026-12-04T10:00:00.000Z'),
  })
}

async function failure(promise: Promise<unknown>): Promise<ResourceError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ResourceError) return error
    throw error
  }
  throw new Error('expected a ResourceError')
}

const tool = (attributes: Record<string, unknown>) => ({ data: { type: 'tool', attributes } })

describe('Registry', () => {
  it('holds the eight kinds of the plan', () => {
    expect(REGISTRY_KINDS).toEqual([
      'tool',
      'rule',
      'skill',
      'agent',
      'provider',
      'mcp-server',
      'hook',
      'livery',
    ])
  })

  it('registers a tool with the defaults', async () => {
    const created = await registry().create('tool', tool({ name: 'search' }))
    expect(created.attributes).toEqual({
      name: 'search',
      description: '',
      inputSchema: { type: 'object' },
      execution: 'server',
      approval: 'ask',
      webhookUrl: null,
    })
  })

  it('refuses a second resource of a kind with the same name', async () => {
    const r = registry()
    await r.create('tool', tool({ name: 'search' }))
    const error = await failure(r.create('tool', tool({ name: 'search' })))
    expect(error.code).toBe('conflict')
    expect(error.pointer).toBe('/data/attributes/name')
  })

  it('refuses a rename to a name that another resource has', async () => {
    const r = registry()
    await r.create('rule', { data: { type: 'rule', attributes: { name: 'a' } } })
    const b = await r.create('rule', { data: { type: 'rule', attributes: { name: 'b' } } })
    const error = await failure(
      r.update('rule', b.id, { data: { type: 'rule', attributes: { name: 'a' } } }),
    )
    expect(error.code).toBe('conflict')
  })

  it('finds a resource by name', async () => {
    const r = registry()
    const created = await r.create('tool', tool({ name: 'search' }))
    expect(await r.findByName('tool', 'search')).toEqual(created)
    expect(await r.findByName('tool', 'other')).toBeNull()
  })

  it('needs a webhook URL for a webhook tool', async () => {
    const error = await failure(
      registry().create('tool', tool({ name: 'hook', execution: 'webhook' })),
    )
    expect(error.pointer).toBe('/data/attributes/webhookUrl')
  })

  it('holds a credential reference for a provider, never a secret', async () => {
    const r = registry()
    const created = await r.create('provider', {
      data: {
        type: 'provider',
        attributes: { name: 'Claude', kind: 'anthropic', credentialRef: 'vault:anthropic' },
      },
    })
    expect(created.attributes).toEqual({
      name: 'Claude',
      kind: 'anthropic',
      baseUrl: null,
      credentialRef: 'vault:anthropic',
    })
    const secret = await failure(
      r.create('provider', {
        data: {
          type: 'provider',
          attributes: { name: 'Other', kind: 'openai', apiKey: 'sk-123' },
        },
      }),
    )
    expect(secret.pointer).toBe('/data/attributes/apiKey')
    const raw = await failure(
      r.create('provider', {
        data: {
          type: 'provider',
          attributes: { name: 'Raw', kind: 'openai', credentialRef: 'sk-proj-abcdef' },
        },
      }),
    )
    expect(raw.pointer).toBe('/data/attributes/credentialRef')
    const local = await r.create('provider', {
      data: { type: 'provider', attributes: { name: 'Local', kind: 'ollama' } },
    })
    expect(local.attributes.credentialRef).toBeNull()
  })

  it('needs a command for a stdio MCP server and a URL for a Streamable HTTP one', async () => {
    const r = registry()
    const stdio = await failure(
      r.create('mcp-server', {
        data: { type: 'mcp-server', attributes: { name: 'fs', transport: 'stdio' } },
      }),
    )
    expect(stdio.pointer).toBe('/data/attributes/command')
    const http = await failure(
      r.create('mcp-server', {
        data: { type: 'mcp-server', attributes: { name: 'web', transport: 'streamable-http' } },
      }),
    )
    expect(http.pointer).toBe('/data/attributes/url')
    for (const [name, fields] of [
      ['fs', { transport: 'stdio', command: 'mcp-fs' }],
      ['web', { transport: 'streamable-http', url: 'https://mcp.test' }],
    ] as const)
      expect(
        await r.create('mcp-server', {
          data: { type: 'mcp-server', attributes: { name, ...fields } },
        }),
      ).toMatchObject({ attributes: { name, ...fields } })
  })

  it('takes a webhook tool with a URL, and a server tool with none', async () => {
    const r = registry()
    const hook = { name: 'a', execution: 'webhook', webhookUrl: 'https://hook.test' }
    expect((await r.create('tool', tool(hook))).attributes.webhookUrl).toBe('https://hook.test')
    expect((await r.create('tool', tool({ name: 'b' }))).attributes.webhookUrl).toBeNull()
  })

  it('checks the name of a kind of the registry only, and only when it changes', async () => {
    const r = registry()
    // The trusted `insert` skips no rule, so two records get the same name in the store.
    const one = await r.create('tool', tool({ name: 'one' }))
    await r.resources.store.put({ ...one, id: 'copy' })
    const changed = await r.update('tool', one.id, tool({ name: 'one', approval: 'auto' }))
    expect(changed.attributes.approval).toBe('auto')
    const file = { name: 'a.txt', mediaType: 'text/plain' }
    const body = { data: { type: 'attachment', attributes: file } }
    await r.resources.create('attachment', body)
    expect((await r.resources.create('attachment', body)).attributes.name).toBe('a.txt')
  })

  it('runs the rules of the options after its own rules', async () => {
    const seen: string[] = []
    const r = new Registry({ rules: [(type, next) => void seen.push(`${type} ${next.id}`)] })
    const created = await r.create('tool', tool({ name: 'a' }))
    await failure(r.create('tool', tool({ name: 'a' })))
    expect(seen).toEqual([`tool ${created.id}`])
  })

  it('gives version 1 to a new skill, and a new version on each change', async () => {
    const r = registry()
    const created = await r.create('skill', {
      data: { type: 'skill', attributes: { name: 'pdf', description: 'Reads PDF files.' } },
    })
    expect(created.attributes).toEqual({
      name: 'pdf',
      description: 'Reads PDF files.',
      body: '',
      version: 1,
      tools: [],
      triggers: [],
      pinned: false,
      enabled: true,
    })
    const changed = await r.update('skill', created.id, {
      data: { type: 'skill', attributes: { body: 'Use pdftotext.' } },
    })
    expect(changed.attributes.version).toBe(2)
  })

  it('checks the document of a livery with the livery JSON Schema', async () => {
    const r = registry()
    const error = await failure(
      r.create('livery', {
        data: { type: 'livery', attributes: { name: 'bench', document: { name: 'bench' } } },
      }),
    )
    expect(error.pointer).toBe('/data/attributes/document')
    expect(error.message).toMatch(/^The livery is not valid: \/ must have required property/)
    const nested = { name: 'bench', tokens: 1, launcher: { mode: 'bubble' } }
    const inner = await failure(
      r.create('livery', {
        data: { type: 'livery', attributes: { name: 'bench', document: nested } },
      }),
    )
    expect(inner.message).toMatch(/^The livery is not valid: \/tokens must be/)
    const created = await r.create('livery', {
      data: {
        type: 'livery',
        attributes: {
          name: 'bench',
          document: {
            name: 'bench',
            tokens: { light: {}, dark: {} },
            launcher: { mode: 'bubble' },
          },
        },
      },
    })
    expect(created.attributes.name).toBe('bench')
  })

  it('refuses a relationship to a resource that does not exist', async () => {
    const error = await failure(
      registry().create('agent', {
        data: {
          type: 'agent',
          attributes: { name: 'helper', kind: 'loop' },
          relationships: { provider: { data: { type: 'provider', id: 'missing' } } },
        },
      }),
    )
    expect(error.pointer).toBe('/data/relationships/provider')
  })

  it('tells each listener about each change', async () => {
    const r = registry()
    const changes: string[] = []
    const stop = r.onChange(change => changes.push(`${change.op} ${change.type} ${change.id}`))
    const created = await r.create('tool', tool({ name: 'search' }))
    await r.update('tool', created.id, { data: { type: 'tool', attributes: { approval: 'auto' } } })
    await r.delete('tool', created.id)
    expect(await r.delete('tool', created.id)).toBe(false)
    stop()
    await r.create('tool', tool({ name: 'other' }))
    expect(changes).toEqual(['create tool r1', 'update tool r1', 'delete tool r1'])
  })
})

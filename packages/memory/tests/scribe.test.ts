// The adapter on the real Scribe packages. The search is `postgresSearch` of `@scribe-ts/server`
// on PGlite with pgvector, and `pinecone` of `@scribe-ts/pinecone` with `pineconeEngine` on a
// fake Pinecone data plane. The tests need no network and no key.
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import type { SearchProvider } from '@scribe-ts/core'
import { pinecone } from '@scribe-ts/pinecone'
import { pineconeEngine, postgresSearch } from '@scribe-ts/server'
import type { IndexEngine } from '@scribe-ts/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HashEmbedder, cosineSimilarity } from '@foreman-ts/memory'
import { memoryStoreContract } from '@foreman-ts/memory/contract'
import { scribeMemoryStore } from '@foreman-ts/memory/scribe'
import type { ScribeQuery, ScribeSearchProvider } from '@foreman-ts/memory/scribe'

const embedder = new HashEmbedder({ dimensions: 64 })

let db: PGlite
let count = 0
beforeAll(async () => {
  db = await PGlite.create({ extensions: { vector } })
  await db.exec('CREATE EXTENSION IF NOT EXISTS vector')
})
afterAll(async () => {
  await db.close()
})

const COLUMNS = [
  'id',
  'memoryId',
  'text',
  'session',
  'user',
  'agent',
  'metadata',
  'createdAt',
  'embedding',
]

/** Scribe has no Postgres engine: the host writes its own table. This is such a host. */
function postgresEngine(table: string): IndexEngine {
  const names = COLUMNS.map(name => `"${name}"`)
  return {
    name: 'postgres',
    async upsert(docs) {
      for (const doc of docs)
        await db.query(
          `INSERT INTO ${table} (${names.join(', ')})
           VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})
           ON CONFLICT (id) DO UPDATE SET ${names.map(n => `${n} = EXCLUDED.${n}`).join(', ')}`,
          COLUMNS.map(name =>
            name === 'embedding' ? JSON.stringify(doc[name]) : (doc[name] ?? null),
          ),
        )
    },
    async delete(ids) {
      await db.query(`DELETE FROM ${table} WHERE id = ANY($1)`, [ids])
    },
  }
}

async function postgresOptions() {
  const table = `scribe_${++count}`
  await db.exec(`CREATE TABLE ${table} (
    id text PRIMARY KEY, "memoryId" text, text text, session text, "user" text, agent text,
    metadata text, "createdAt" text, embedding vector(64))`)
  const provider = postgresSearch({
    pool: db,
    indexes: {
      'foreman-memories': {
        table,
        strategy: 'vector',
        schema: {
          searchable: ['text'],
          filterable: ['memoryId', 'session', 'user', 'agent'],
          vector: 'embedding',
        },
      },
    },
  })
  return { provider, engine: postgresEngine(table), embedder, vectorField: 'embedding' }
}

interface PineconeVector {
  id: string
  values: number[]
  metadata: Record<string, unknown>
}
type PineconeFilter = { $and: PineconeFilter[] } | Record<string, { $eq: string }>

/** The Pinecone operations that the packages call, on a map. */
class FakePinecone {
  readonly vectors = new Map<string, PineconeVector>()

  #matches(metadata: Record<string, unknown>, filter: PineconeFilter): boolean {
    if (Array.isArray(filter.$and)) return filter.$and.every(f => this.#matches(metadata, f))
    return Object.entries(filter).every(([key, value]) => metadata[key] === value.$eq)
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const { pathname } = new URL(request.url)
    if (pathname === '/vectors/upsert') {
      const { vectors } = (await request.json()) as { vectors: PineconeVector[] }
      for (const item of vectors) this.vectors.set(item.id, item)
      return Response.json({ upsertedCount: vectors.length })
    }
    if (pathname === '/vectors/delete') {
      const { ids } = (await request.json()) as { ids: string[] }
      for (const id of ids) this.vectors.delete(id)
      return Response.json({})
    }
    if (pathname !== '/foreman-memories/query') return new Response('', { status: 404 })
    const query = (await request.json()) as {
      vector: number[]
      topK: number
      filter?: PineconeFilter
    }
    const matches = [...this.vectors.values()]
      .filter(item => query.filter === undefined || this.#matches(item.metadata, query.filter))
      .map(({ id, values, metadata }) => ({
        id,
        metadata,
        score: cosineSimilarity(query.vector, values),
      }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .slice(0, query.topK)
    return Response.json({ matches })
  }
}

function pineconeOptions(service = new FakePinecone()) {
  return {
    provider: pinecone({ baseUrl: 'http://pinecone.test', fetch: service.fetch }),
    engine: pineconeEngine({
      host: 'http://pinecone.test',
      apiKey: 'test',
      embed: async text => (await embedder.embed([text]))[0],
      text: doc => String(doc['text']),
      fetch: service.fetch,
    }),
    embedder,
  }
}

describe('scribeMemoryStore on postgresSearch', () => {
  for (const c of memoryStoreContract({
    create: async () => scribeMemoryStore(await postgresOptions()),
  }))
    it(c.name, c.run)

  it('clears a scope with more memories than one page', async () => {
    const store = scribeMemoryStore(await postgresOptions())
    await store.add(
      Array.from({ length: 205 }, (_, i) => ({ text: `note ${i}`, scope: { user: 'u1' } })),
    )
    await store.add([{ id: 'kept', text: 'a note', scope: { user: 'u2' } }])
    expect(await store.clear({ user: 'u1' })).toBe(205)
    expect((await store.search('note')).map(hit => hit.memory.id)).toEqual(['kept'])
  })
})

describe('scribeMemoryStore on Pinecone', () => {
  for (const c of memoryStoreContract({ create: async () => scribeMemoryStore(pineconeOptions()) }))
    it(c.name, c.run)

  it('writes a flat document, because an engine can drop a nested value', async () => {
    const service = new FakePinecone()
    const store = scribeMemoryStore({
      ...pineconeOptions(service),
      clock: () => new Date('2026-12-04T10:00:00Z'),
    })
    await store.add([{ id: 'a', text: 'green tea', scope: { user: 'u1' }, metadata: { k: [1] } }])
    expect(service.vectors.get('a')?.metadata).toEqual({
      memoryId: 'a',
      text: 'green tea',
      user: 'u1',
      createdAt: '2026-12-04T10:00:00.000Z',
      metadata: '{"k":[1]}',
    })
  })
})

describe('scribeMemoryStore', () => {
  const engine = (docs: unknown[] = []): IndexEngine => ({
    name: 'fake',
    upsert: async batch => void docs.push(...batch),
    delete: async () => undefined,
  })
  const provider = (
    hits: { id: string; score: number | null; document: { id: string } }[] = [],
    asked: [string, ScribeQuery][] = [],
  ): ScribeSearchProvider => ({
    supports: ['vector', 'filters'],
    search: async (index, query) => {
      asked.push([index, query])
      return { hits }
    },
  })

  it('takes each Scribe search provider and engine', () => {
    const takes = (real: SearchProvider): ScribeSearchProvider => real
    expect(takes).toBeTypeOf('function')
  })

  it('refuses a provider with no vector search or no filters', () => {
    for (const supports of [['text', 'filters'], ['vector']])
      expect(() =>
        scribeMemoryStore({ provider: { ...provider(), supports }, engine: engine(), embedder }),
      ).toThrow(new TypeError('The Scribe provider must support vector and filters.'))
  })

  it('sends the vector, the scope as the filter, and the index of the store', async () => {
    const asked: [string, ScribeQuery][] = []
    const options = { provider: provider([], asked), engine: engine(), embedder }
    await scribeMemoryStore(options).search('  ', { scope: { user: 'u1' } })
    expect(asked).toEqual([])
    await scribeMemoryStore(options).search('tea', { limit: 3 })
    await scribeMemoryStore({ ...options, index: 'mem' }).search('tea', {
      scope: { user: 'u1', agent: 'a1' },
    })
    const [tea] = await embedder.embed(['tea'])
    const query = { q: '', semantic: { vector: tea }, page: 1, highlight: false }
    expect(asked).toEqual([
      ['foreman-memories', { ...query, perPage: 3 }],
      [
        'mem',
        {
          ...query,
          perPage: 5,
          filter: {
            and: [
              { field: 'user', op: 'eq', value: 'u1' },
              { field: 'agent', op: 'eq', value: 'a1' },
            ],
          },
        },
      ],
    ])
  })

  it('writes the last memory when one add has the same id two times', async () => {
    const docs: unknown[] = []
    const store = scribeMemoryStore({ provider: provider(), engine: engine(docs), embedder })
    const added = await store.add([
      { id: 'x', text: 'first text' },
      { id: 'x', text: 'second text' },
    ])
    expect(added.map(memory => memory.text)).toEqual(['first text', 'second text'])
    expect(docs).toEqual([expect.objectContaining({ id: 'x', text: 'second text' })])
  })

  it('keeps the order of the engine when it gives no scores', async () => {
    const hits = ['b', 'a'].map(id => ({ id, score: null, document: { id } }))
    const store = scribeMemoryStore({ provider: provider(hits), engine: engine(), embedder })
    const found = await store.search('x')
    expect(found.map(hit => [hit.memory.id, hit.score])).toEqual([
      ['b', 0],
      ['a', 0],
    ])
    expect(found[0].memory).toMatchObject({ text: '', scope: {}, metadata: {} })
  })

  it('does not write after the signal aborts', async () => {
    const docs: unknown[] = []
    const store = scribeMemoryStore({ provider: provider(), engine: engine(docs), embedder })
    await expect(
      store.add([{ text: 'tea' }], { signal: AbortSignal.abort(new Error('stop')) }),
    ).rejects.toThrow('stop')
    expect(docs).toEqual([])
  })
})

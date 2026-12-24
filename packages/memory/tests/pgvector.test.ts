import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HashEmbedder, memoryTableSql, pgvectorMemoryStore } from '@foreman-ts/memory'
import type { PgQueryable } from '@foreman-ts/memory'
import { memoryStoreContract } from '@foreman-ts/memory/contract'

// The pgvector store on PGlite with the real pgvector extension (`@electric-sql/pglite-pgvector`),
// so that the gate needs no Postgres server. The store makes the extension and the HNSW index.
// The live test (tests/live) runs the same store on a Postgres server.
let db: PGlite
let count = 0
beforeAll(async () => {
  db = await PGlite.create({ extensions: { vector } })
})
afterAll(async () => {
  await db.close()
})

const options = () => ({
  client: db,
  embedder: new HashEmbedder({ dimensions: 64 }),
  table: `memories_${++count}`,
})

describe('pgvectorMemoryStore on PGlite', () => {
  for (const c of memoryStoreContract({ create: () => pgvectorMemoryStore(options()) }))
    it(c.name, c.run)

  it('takes a pg Pool and a pg Client as its client', () => {
    const takes = (client: PgQueryable) => client
    const check = (pool: pg.Pool, client: pg.Client) => [takes(pool), takes(client)]
    expect(check).toBeTypeOf('function')
  })

  it('makes the table, and a second store on the same table keeps the memories', async () => {
    const first = await pgvectorMemoryStore({ ...options(), table: 'kept' })
    await first.add([{ id: 'm1', text: 'green tea' }])
    const second = await pgvectorMemoryStore({ ...options(), table: 'kept' })
    expect((await second.search('tea')).map(hit => hit.memory.id)).toEqual(['m1'])
  })

  it('does not make the table when migrate is false', async () => {
    await pgvectorMemoryStore({ ...options(), table: 'absent', migrate: false })
    const rows = await db.query(`SELECT to_regclass('absent') AS t`)
    expect(rows.rows).toEqual([{ t: null }])
  })

  it('keeps the last memory when one add has the same id two times', async () => {
    const store = await pgvectorMemoryStore(options())
    const added = await store.add([
      { id: 'x', text: 'first text' },
      { id: 'x', text: 'second text' },
    ])
    expect(added.map(memory => memory.text)).toEqual(['first text', 'second text'])
    const hits = await store.search('text', { limit: 10 })
    expect(hits.map(hit => hit.memory.text)).toEqual(['second text'])
  })

  it('uses the real extension, with the HNSW index on the embedding', async () => {
    await pgvectorMemoryStore({ ...options(), table: 'indexed' })
    const extension = await db.query(`SELECT extname FROM pg_extension WHERE extname = 'vector'`)
    expect(extension.rows).toEqual([{ extname: 'vector' }])
    const index = await db.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'indexed_embedding_idx'`,
    )
    expect(index.rows[0]?.indexdef).toContain('USING hnsw (embedding vector_cosine_ops)')
  })

  it('finds the memories of a small scope when Postgres reads the vector index', async () => {
    const store = await pgvectorMemoryStore(options())
    const other = { user: 'u2' }
    await store.add([
      ...Array.from({ length: 100 }, (_, i) => ({ text: `green tea ${i}`, scope: other })),
      { id: 'mine', text: 'The dog Rex likes tea', scope: { user: 'u1' } },
    ])
    // A large table: a sort of each row costs more than the index.
    await db.exec('SET enable_sort = off; SET enable_seqscan = off')
    try {
      const hits = await store.search('green tea', { scope: { user: 'u1' } })
      expect(hits.map(hit => hit.memory.id)).toEqual(['mine'])
      expect(await store.search('green tea', { limit: 3 })).toHaveLength(3)
    } finally {
      await db.exec('RESET enable_sort; RESET enable_seqscan')
    }
  })

  it('writes nothing for an empty list, and the scope and the metadata of each memory', async () => {
    const seen: unknown[][] = []
    const client: PgQueryable = {
      query: async (_sql, params = []) => {
        seen.push(params)
        return { rows: [] }
      },
    }
    const embedder = new HashEmbedder({ dimensions: 2 })
    const clock = () => new Date('2026-12-04T10:00:00.000Z')
    const store = await pgvectorMemoryStore({ client, embedder, clock, migrate: false })
    expect(await store.add([])).toEqual([])
    expect(seen).toEqual([])
    await store.add([
      { id: 'a', text: 'tea', scope: { session: 's', user: 'u', agent: 'g' }, metadata: { n: 1 } },
      { id: 'b', text: 'tea' },
    ])
    const [params] = seen
    const at = '2026-12-04T10:00:00.000Z'
    expect(params?.slice(0, 6)).toEqual(['a', 'tea', 's', 'u', 'g', '{"n":1}'])
    expect(params?.slice(7, 14)).toEqual([at, 'b', 'tea', null, null, null, '{}'])
    expect(params?.at(-1)).toBe(at)
  })

  it('refuses a table name that is not a plain SQL name', async () => {
    await expect(pgvectorMemoryStore({ ...options(), table: 'x; DROP TABLE y' })).rejects.toThrow(
      TypeError,
    )
  })
})

describe('memoryTableSql', () => {
  it('makes the extension, the table, the scope indexes and an HNSW index by default', () => {
    expect(memoryTableSql({ table: 'mem', dimensions: 3 })).toEqual([
      'CREATE EXTENSION IF NOT EXISTS vector',
      'CREATE TABLE IF NOT EXISTS mem (id TEXT PRIMARY KEY, text TEXT NOT NULL, session_id TEXT, user_id TEXT, agent_id TEXT, metadata JSONB NOT NULL, embedding vector(3) NOT NULL, created_at TIMESTAMPTZ NOT NULL)',
      'CREATE INDEX IF NOT EXISTS mem_session_idx ON mem (session_id)',
      'CREATE INDEX IF NOT EXISTS mem_user_idx ON mem (user_id)',
      'CREATE INDEX IF NOT EXISTS mem_agent_idx ON mem (agent_id)',
      'CREATE INDEX IF NOT EXISTS mem_embedding_idx ON mem USING hnsw (embedding vector_cosine_ops)',
    ])
  })

  it('leaves out the extension and the vector index when asked', () => {
    const sql = memoryTableSql({ table: 'mem', dimensions: 3, extension: false, index: 'none' })
    expect(sql).toHaveLength(4)
    expect(sql.join('\n')).not.toMatch(/EXTENSION|hnsw/)
  })
})

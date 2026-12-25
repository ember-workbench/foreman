// A memory store on Postgres with the pgvector extension (ADR 0071). It takes a `pg` Pool or
// Client (or any object with the same `query`), so the package has no runtime dependency on a
// driver. One table keeps each memory, its scope, its metadata and its vector. A search orders
// the rows by the cosine distance (`<=>`) to the vector of the query.
import type { JsonObject } from '@foreman-ts/protocol'
import { aboveMinScore, checkInput, checkSearch, clearScope, embedAll } from './check'
import type {
  Embedder,
  MemoryHit,
  MemoryInput,
  MemoryRecord,
  MemoryScope,
  MemorySearchOptions,
  MemoryStore,
  ScopeField,
} from './types'
import { SCOPE_FIELDS } from './types'

/** The part of a `pg` Pool or Client (and of PGlite) that the store uses. */
export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>
}

export interface MemoryTableOptions {
  /** The name of the table: a plain SQL name. Default `foreman_memories`. */
  table?: string
  dimensions: number
  /** Run `CREATE EXTENSION IF NOT EXISTS vector`. Default true. */
  extension?: boolean
  /** The index of the vectors: `hnsw` (default) or `none`. */
  index?: 'hnsw' | 'none'
}

export interface PgvectorMemoryStoreOptions extends Omit<MemoryTableOptions, 'dimensions'> {
  client: PgQueryable
  embedder: Embedder
  /** Make the table and the indexes. Default true. */
  migrate?: boolean
  /** The time of a new memory. Default: the system clock. */
  clock?: () => Date
  /** Makes the id of a memory with no id. Default: a random UUID. */
  ids?: () => string
}

const DEFAULT_TABLE = 'foreman_memories'

/** The column of each scope field. */
const COLUMN = {
  session: 'session_id',
  user: 'user_id',
  agent: 'agent_id',
} as const satisfies Record<ScopeField, string>

function tableName(table: string | undefined): string {
  const name = table ?? DEFAULT_TABLE
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name))
    throw new TypeError(`The table name must be a plain SQL name, not ${JSON.stringify(name)}.`)
  return name
}

/** The SQL that makes the table and its indexes, in order. */
export function memoryTableSql(options: MemoryTableOptions): string[] {
  const table = tableName(options.table)
  const sql: string[] = []
  if (options.extension ?? true) sql.push('CREATE EXTENSION IF NOT EXISTS vector')
  sql.push(
    `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, text TEXT NOT NULL, session_id TEXT, user_id TEXT, agent_id TEXT, metadata JSONB NOT NULL, embedding vector(${options.dimensions}) NOT NULL, created_at TIMESTAMPTZ NOT NULL)`,
  )
  for (const field of SCOPE_FIELDS)
    sql.push(`CREATE INDEX IF NOT EXISTS ${table}_${field}_idx ON ${table} (${COLUMN[field]})`)
  if ((options.index ?? 'hnsw') === 'hnsw')
    sql.push(
      `CREATE INDEX IF NOT EXISTS ${table}_embedding_idx ON ${table} USING hnsw (embedding vector_cosine_ops)`,
    )
  return sql
}

/** The text form of a pgvector value: `[1,2,3]`. */
const vectorText = (vector: readonly number[]) => `[${vector.join(',')}]`

interface Row {
  id: string
  text: string
  session_id: string | null
  user_id: string | null
  agent_id: string | null
  metadata: JsonObject | string
  created_at: Date | string
  score?: number | string
}

function recordOf(row: Row): MemoryRecord {
  const scope: MemoryScope = {}
  for (const field of SCOPE_FIELDS) {
    const value = row[COLUMN[field]]
    if (value !== null) scope[field] = value
  }
  return {
    id: row.id,
    text: row.text,
    scope,
    metadata:
      typeof row.metadata === 'string' ? (JSON.parse(row.metadata) as JsonObject) : row.metadata,
    createdAt: new Date(row.created_at).toISOString(),
  }
}

/** The parameters of one row of an insert, in the order of `rowSql`. */
const rowOf = (record: MemoryRecord, vector: readonly number[]) => [
  record.id,
  record.text,
  record.scope.session ?? null,
  record.scope.user ?? null,
  record.scope.agent ?? null,
  JSON.stringify(record.metadata),
  vectorText(vector),
  record.createdAt,
]

/** The SQL of one row of an insert, with its parameters after `$at`. */
const rowSql = (at: number) =>
  `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5}, $${at + 6}::jsonb, $${at + 7}::vector, $${at + 8}::timestamptz)`

/** A WHERE clause for a scope. The parameters start at `$first`. */
function scopeWhere(scope: MemoryScope, first: number): { sql: string; params: string[] } {
  const parts: string[] = []
  const params: string[] = []
  for (const field of SCOPE_FIELDS) {
    const value = scope[field]
    if (value === undefined) continue
    params.push(value)
    parts.push(`${COLUMN[field]} = $${first + params.length - 1}`)
  }
  return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params }
}

export class PgvectorMemoryStore implements MemoryStore {
  readonly table: string
  #client: PgQueryable
  #embedder: Embedder
  #clock: () => Date
  #ids: () => string

  constructor(options: PgvectorMemoryStoreOptions) {
    this.table = tableName(options.table)
    this.#client = options.client
    this.#embedder = options.embedder
    this.#clock = options.clock ?? (() => new Date())
    this.#ids = options.ids ?? (() => crypto.randomUUID())
  }

  /** Makes the table and the indexes, when they are not there. */
  async migrate(options: Pick<MemoryTableOptions, 'extension' | 'index'> = {}): Promise<void> {
    for (const sql of memoryTableSql({
      ...options,
      table: this.table,
      dimensions: this.#embedder.dimensions,
    }))
      await this.#client.query(sql)
  }

  async add(
    memories: readonly MemoryInput[],
    options: { signal?: AbortSignal } = {},
  ): Promise<MemoryRecord[]> {
    const inputs = memories.map(checkInput)
    const vectors = await embedAll(
      this.#embedder,
      inputs.map(input => input.text),
      options.signal,
    )
    const createdAt = this.#clock().toISOString()
    const records = inputs.map((input): MemoryRecord => ({
      id: input.id ?? this.#ids(),
      text: input.text,
      scope: input.scope,
      metadata: input.metadata,
      createdAt,
    }))
    await this.#write(records, vectors)
    return records.map(record => structuredClone(record))
  }

  async #write(records: readonly MemoryRecord[], vectors: readonly number[][]): Promise<void> {
    // One statement cannot change a row two times: the last memory with an id wins.
    const last = new Map<string, number>()
    records.forEach((record, index) => last.set(record.id, index))
    const rows = [...last.values()].map(index => rowOf(records[index], vectors[index]))
    if (rows.length === 0) return
    const values = rows.map((row, index) => rowSql(index * row.length))
    await this.#client.query(
      `INSERT INTO ${this.table} (id, text, session_id, user_id, agent_id, metadata, embedding, created_at) VALUES ${values.join(', ')} ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, session_id = EXCLUDED.session_id, user_id = EXCLUDED.user_id, agent_id = EXCLUDED.agent_id, metadata = EXCLUDED.metadata, embedding = EXCLUDED.embedding, created_at = EXCLUDED.created_at`,
      rows.flat(),
    )
  }

  async search(query: string, options: MemorySearchOptions = {}): Promise<MemoryHit[]> {
    const { scope, limit, minScore } = checkSearch(options)
    if (query.trim() === '') return []
    const [vector] = await embedAll(this.#embedder, [query], options.signal)
    const where = scopeWhere(scope, 2)
    // The vector index gives only its nearest rows, and a filter runs after it. A small scope could
    // then lose each hit, so a search with a scope reads the rows of the scope first.
    const [first, from] = where.sql
      ? [`WITH scoped AS MATERIALIZED (SELECT * FROM ${this.table} ${where.sql}) `, 'scoped']
      : ['', this.table]
    const { rows } = await this.#client.query(
      `${first}SELECT id, text, session_id, user_id, agent_id, metadata, created_at, 1 - (embedding <=> $1::vector) AS score FROM ${from} ORDER BY embedding <=> $1::vector, id LIMIT ${limit}`,
      [vectorText(vector), ...where.params],
    )
    const hits = (rows as Row[]).map(row => {
      const score = Number(row.score)
      return { memory: recordOf(row), score: Number.isNaN(score) ? 0 : score }
    })
    // The rows come in the order of the score, so a filter after the limit gives the same hits
    // as a filter before it, and the vector index can still serve the ORDER BY.
    return aboveMinScore(hits, minScore)
  }

  async delete(id: string): Promise<boolean> {
    const { rows } = await this.#client.query(
      `DELETE FROM ${this.table} WHERE id = $1 RETURNING id`,
      [id],
    )
    return rows.length > 0
  }

  async clear(scope: MemoryScope): Promise<number> {
    const where = scopeWhere(clearScope(scope), 1)
    const { rows } = await this.#client.query(
      `DELETE FROM ${this.table} ${where.sql} RETURNING id`,
      where.params,
    )
    return rows.length
  }
}

/** Makes a pgvector memory store. Unless `migrate` is false, it makes the table first. */
export async function pgvectorMemoryStore(
  options: PgvectorMemoryStoreOptions,
): Promise<PgvectorMemoryStore> {
  const store = new PgvectorMemoryStore(options)
  if (options.migrate ?? true)
    await store.migrate({
      ...(options.extension === undefined ? {} : { extension: options.extension }),
      ...(options.index === undefined ? {} : { index: options.index }),
    })
  return store
}

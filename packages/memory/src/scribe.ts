// The Scribe adapter of the retrieval memory (ADR 0073). Scribe reads and writes with two
// objects: a search provider (`SearchProvider` of `@scribe-ts/core`, for example `pinecone()`)
// and an index engine (`IndexEngine` of `@scribe-ts/server`, for example `pineconeEngine()`).
//
// The adapter takes the two by injection, on the structural types below. They are the part of
// the types of Scribe 1.1.0 that the adapter uses, so this package has no dependency on Scribe.
// The tests run the adapter on the real packages.
//
// Scribe ships no model, so the store needs an `Embedder`, as the other stores on vectors do.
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
} from './types'
import { SCOPE_FIELDS } from './types'

/** A document of an index: an id and flat fields. */
export type ScribeDocument = { id: string } & Record<string, unknown>

/** A filter on documents: each field must have its value. */
export interface ScribeFilter {
  and: { field: string; op: 'eq'; value: string }[]
}

/** The part of the `SearchQuery` of Scribe that the adapter sends. */
export interface ScribeQuery {
  q: string
  semantic: { vector: number[] }
  filter?: ScribeFilter
  highlight: false
  page: number
  perPage: number
  signal?: AbortSignal
}

/** The part of a `Hit` of Scribe that the adapter reads. */
export interface ScribeHit {
  id: string
  document: { id: string }
  /** The score of the engine, or null when the engine gives none. */
  score: number | null
}

/** The part of the `SearchProvider` of Scribe that the adapter uses. */
export interface ScribeSearchProvider {
  readonly supports: readonly string[]
  search(index: string, query: ScribeQuery): Promise<{ hits: ScribeHit[] }>
}

/** The part of the `IndexEngine` of Scribe that the adapter uses. */
export interface ScribeIndexEngine {
  /** Inserts the documents, or replaces the documents with the same ids. */
  upsert(documents: ScribeDocument[]): Promise<void>
  delete(ids: string[]): Promise<void>
}

export interface ScribeMemoryStoreOptions {
  /** Finds the memories. It must support `vector` and `filters`. */
  provider: ScribeSearchProvider
  /** Writes and deletes the memories, in the index that `provider` reads. */
  engine: ScribeIndexEngine
  /** Embeds each query, and each memory when `vectorField` is set. */
  embedder: Embedder
  /** The name of the index in the provider. Default `foreman-memories`. */
  index?: string
  /**
   * The field of a document that gets its vector. Do not set it for an engine that embeds the
   * text itself, as `pineconeEngine` does. That engine must use the same model as `embedder`.
   */
  vectorField?: string
  /** The time of a new memory. Default: the system clock. */
  clock?: () => Date
  /** Makes the id of a memory with no id. Default: a random UUID. */
  ids?: () => string
}

/** The time of a document that has no `createdAt`. */
const NO_TIME = new Date(0).toISOString()

/** The number of memories in one page of a list. */
const PAGE = 100

/** The metadata of a document: JSON text, because some engines drop a nested value. */
function metadataOf(value: unknown): JsonObject {
  return typeof value === 'string' ? (JSON.parse(value) as JsonObject) : {}
}

/**
 * The fields of a memory. `memoryId` has the id again, because some engines (Pinecone) cannot
 * filter on the id of a document.
 */
function documentOf(memory: MemoryRecord): ScribeDocument {
  return {
    id: memory.id,
    memoryId: memory.id,
    text: memory.text,
    ...memory.scope,
    createdAt: memory.createdAt,
    metadata: JSON.stringify(memory.metadata),
  }
}

function recordOf(hit: ScribeHit): MemoryRecord {
  const fields = new Map<string, unknown>(Object.entries(hit.document))
  const text = fields.get('text')
  const createdAt = fields.get('createdAt')
  const scope: MemoryScope = {}
  for (const field of SCOPE_FIELDS) {
    const value = fields.get(field)
    if (typeof value === 'string') scope[field] = value
  }
  return {
    id: hit.id,
    text: typeof text === 'string' ? text : '',
    scope,
    metadata: metadataOf(fields.get('metadata')),
    createdAt: typeof createdAt === 'string' ? createdAt : NO_TIME,
  }
}

/** A filter on the fields, or no filter when there are none. */
function filterOf(fields: Record<string, string>): { filter?: ScribeFilter } {
  const and = Object.entries(fields).map(([field, value]) => ({ field, op: 'eq' as const, value }))
  return and.length === 0 ? {} : { filter: { and } }
}

class ScribeMemoryStore implements MemoryStore {
  #options: ScribeMemoryStoreOptions
  #index: string
  #clock: () => Date
  #ids: () => string

  constructor(options: ScribeMemoryStoreOptions) {
    const { supports } = options.provider
    if (!supports.includes('vector') || !supports.includes('filters'))
      throw new TypeError('The Scribe provider must support vector and filters.')
    this.#options = options
    this.#index = options.index ?? 'foreman-memories'
    this.#clock = options.clock ?? (() => new Date())
    this.#ids = options.ids ?? (() => crypto.randomUUID())
  }

  async add(
    memories: readonly MemoryInput[],
    options: { signal?: AbortSignal } = {},
  ): Promise<MemoryRecord[]> {
    const inputs = memories.map(checkInput)
    const createdAt = this.#clock().toISOString()
    const records = inputs.map((input): MemoryRecord => ({
      id: input.id ?? this.#ids(),
      text: input.text,
      scope: input.scope,
      metadata: structuredClone(input.metadata),
      createdAt,
    }))
    // An engine can refuse two documents with the same id in one request. The last one stays.
    const last = [...new Map(records.map(record => [record.id, record])).values()]
    const documents = await this.#documentsOf(last, options.signal)
    options.signal?.throwIfAborted()
    if (documents.length) await this.#options.engine.upsert(documents)
    return records
  }

  async search(query: string, options: MemorySearchOptions = {}): Promise<MemoryHit[]> {
    const { scope, limit, minScore } = checkSearch(options)
    if (query.trim() === '') return []
    const [vector] = await embedAll(this.#options.embedder, [query], options.signal)
    const found = await this.#page(vector, { ...scope }, 1, limit, options.signal)
    const hits = found.map(hit => ({ memory: recordOf(hit), score: hit.score ?? 0 }))
    // The sort keeps the order of the engine for equal scores.
    return aboveMinScore(
      hits.sort((a, b) => b.score - a.score),
      minScore,
    )
  }

  async delete(id: string): Promise<boolean> {
    return (await this.#deleteWhere({ memoryId: id })) > 0
  }

  async clear(scope: MemoryScope): Promise<number> {
    return this.#deleteWhere({ ...clearScope(scope) })
  }

  async #documentsOf(records: MemoryRecord[], signal?: AbortSignal): Promise<ScribeDocument[]> {
    const { embedder, vectorField } = this.#options
    const documents = records.map(documentOf)
    if (vectorField === undefined) return documents
    const vectors = await embedAll(
      embedder,
      records.map(record => record.text),
      signal,
    )
    return documents.map((document, i) => ({ ...document, [vectorField]: vectors[i] }))
  }

  /** One page of the documents that have the fields, the most similar to the vector first. */
  async #page(
    vector: number[],
    fields: Record<string, string>,
    page: number,
    perPage: number,
    signal?: AbortSignal,
  ): Promise<ScribeHit[]> {
    const { hits } = await this.#options.provider.search(this.#index, {
      q: '',
      semantic: { vector },
      ...filterOf(fields),
      highlight: false,
      page,
      perPage,
      ...(signal ? { signal } : {}),
    })
    return hits
  }

  /**
   * Deletes the documents that have the fields, and gives the number. An engine deletes only by
   * id and gives no number, so the store finds the ids first. A vector index has no list, so the
   * store searches with a fixed vector: the filter selects the documents.
   */
  async #deleteWhere(fields: Record<string, string>): Promise<number> {
    const vector = Array.from({ length: this.#options.embedder.dimensions }, (_, i) =>
      i === 0 ? 1 : 0,
    )
    const ids = new Set<string>()
    for (let page = 1; ; page++) {
      const hits = await this.#page(vector, fields, page, PAGE)
      for (const hit of hits) ids.add(hit.id)
      if (hits.length < PAGE) break
    }
    if (ids.size) await this.#options.engine.delete([...ids])
    return ids.size
  }
}

/** A memory store on a Scribe search provider and a Scribe index engine. */
export function scribeMemoryStore(options: ScribeMemoryStoreOptions): MemoryStore {
  return new ScribeMemoryStore(options)
}

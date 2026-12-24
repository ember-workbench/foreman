// The Scribe adapter of the retrieval memory (ADR 0073). This module does not import Scribe
// (`@scribe-ts/*`). The host gives a Scribe client by injection, on the small structural type
// `ScribeClient` below. Scribe 1.1.0 is on npm now, but no one has checked this adapter against
// it. Thus THE SHAPE OF `ScribeClient` IS STILL A GUESS. A later change checks the type against
// the real client, and changes it to fit.
//
// Scribe embeds the texts itself, so this store needs no `Embedder`.
import type { JsonObject, JsonValue } from '@foreman-ts/protocol'
import { aboveMinScore, byScore, checkInput, checkSearch, clearScope } from './check'
import type {
  MemoryHit,
  MemoryInput,
  MemoryRecord,
  MemoryScope,
  MemorySearchOptions,
  MemoryStore,
} from './types'
import { SCOPE_FIELDS } from './types'

/** A document in Scribe: an id, a text to embed, and flat metadata to filter on. */
export interface ScribeDocument {
  id: string
  text: string
  metadata: Record<string, JsonValue>
}

/** A document that a search found, with its score. A higher score is more similar. */
export interface ScribeSearchResult {
  id: string
  text: string
  score: number
  metadata?: Record<string, JsonValue>
}

export interface ScribeSearchOptions {
  limit: number
  /** Each document must have these metadata values. */
  filter?: Record<string, string>
  collection?: string
  signal?: AbortSignal
}

/** The documents to delete: by id, or by metadata values. */
export type ScribeSelector = { ids: string[] } | { filter: Record<string, string> }

/** The part of a Scribe client that the adapter uses. A guess: see the top of this file. */
export interface ScribeClient {
  /** Adds the documents. A document with an existing id replaces it. */
  index(
    documents: ScribeDocument[],
    options?: { collection?: string; signal?: AbortSignal },
  ): Promise<unknown>
  search(query: string, options: ScribeSearchOptions): Promise<ScribeSearchResult[]>
  /** Deletes the documents, and gives the number. */
  delete(selector: ScribeSelector, options?: { collection?: string }): Promise<number>
}

export interface ScribeMemoryStoreOptions {
  client: ScribeClient
  /** The Scribe collection of the memories. Default `foreman-memories`. */
  collection?: string
  /** The time of a new memory. Default: the system clock. */
  clock?: () => Date
  /** Makes the id of a memory with no id. Default: a random UUID. */
  ids?: () => string
}

/** The time of a document that has no `createdAt`. */
const NO_TIME = new Date(0).toISOString()

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The metadata of a document: the scope fields, `createdAt`, and the memory metadata. */
function documentOf(memory: MemoryRecord): ScribeDocument {
  return {
    id: memory.id,
    text: memory.text,
    metadata: { ...memory.scope, createdAt: memory.createdAt, metadata: memory.metadata },
  }
}

function recordOf(result: ScribeSearchResult): MemoryRecord {
  const data = result.metadata ?? {}
  const scope: MemoryScope = {}
  for (const field of SCOPE_FIELDS) {
    const value = data[field]
    if (typeof value === 'string') scope[field] = value
  }
  const metadata = data['metadata']
  const createdAt = data['createdAt']
  return {
    id: result.id,
    text: result.text,
    scope,
    metadata: isObject(metadata) ? metadata : {},
    createdAt: typeof createdAt === 'string' ? createdAt : NO_TIME,
  }
}

class ScribeMemoryStore implements MemoryStore {
  #client: ScribeClient
  #collection: string
  #clock: () => Date
  #ids: () => string

  constructor(options: ScribeMemoryStoreOptions) {
    this.#client = options.client
    this.#collection = options.collection ?? 'foreman-memories'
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
    if (records.length)
      await this.#client.index(records.map(documentOf), {
        collection: this.#collection,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    return records.map(record => structuredClone(record))
  }

  async search(query: string, options: MemorySearchOptions = {}): Promise<MemoryHit[]> {
    const { scope, limit, minScore } = checkSearch(options)
    if (query.trim() === '') return []
    const results = await this.#client.search(query, {
      limit,
      collection: this.#collection,
      ...(Object.keys(scope).length ? { filter: { ...scope } } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const hits = results.map(result => ({ memory: recordOf(result), score: result.score }))
    return aboveMinScore(hits.sort(byScore).slice(0, limit), minScore)
  }

  async delete(id: string): Promise<boolean> {
    return (await this.#client.delete({ ids: [id] }, { collection: this.#collection })) > 0
  }

  async clear(scope: MemoryScope): Promise<number> {
    const filter = { ...clearScope(scope) }
    return this.#client.delete({ filter }, { collection: this.#collection })
  }
}

/** A memory store on a Scribe client. */
export function scribeMemoryStore(options: ScribeMemoryStoreOptions): MemoryStore {
  return new ScribeMemoryStore(options)
}

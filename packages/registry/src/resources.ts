// The resource service: create, read, update and delete for each resource type of the
// protocol, with the checks of the OpenAPI document, the defaults, and the fields that only
// the server sets. The registry and the server use it on the same store.
import { RESOURCE_TYPES } from '@foreman-ts/protocol'
import type { ResourceType, TurnState } from '@foreman-ts/protocol'
import { ResourceError } from './errors'
import { MemoryRecordStore } from './records'
import type {
  AttributesOf,
  RecordOf,
  RecordStore,
  RelationshipFilter,
  RelationshipsOf,
} from './records'
import { checkAttributes, checkWrite } from './validate'
import type { WriteData } from './validate'

const NO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

/** The value of each writable attribute that a create body can leave out. */
const DEFAULTS: { [T in ResourceType]: Partial<AttributesOf[T]> } = {
  session: { title: null, skills: { enabled: [], disabled: [] } },
  turn: { mode: null },
  message: { parts: [] },
  'tool-call': { arguments: {} },
  tool: {
    description: '',
    inputSchema: { type: 'object' },
    execution: 'server',
    approval: 'ask',
    webhookUrl: null,
  },
  rule: { body: '', triggers: [] },
  skill: { body: '', tools: [], triggers: [], pinned: false, enabled: true },
  agent: { model: null, instructions: null, config: {} },
  provider: { baseUrl: null, credentialRef: null },
  'mcp-server': { url: null, command: null, args: [] },
  hook: { enabled: true },
  livery: {},
  approval: { answer: null },
  budget: {
    maxInputTokens: null,
    maxOutputTokens: null,
    maxCostUsd: null,
    maxSteps: null,
    timeoutMs: null,
  },
  attachment: {},
}

/** The read-only attributes of a new resource. Only the server sets them. */
const CREATED: { [T in ResourceType]: (now: string) => Partial<AttributesOf[T]> } = {
  session: now => ({
    state: 'idle',
    createdAt: now,
    updatedAt: now,
    usage: { ...NO_USAGE },
    costUsd: 0,
  }),
  turn: now => ({
    state: 'pending',
    humanKind: null,
    usage: { ...NO_USAGE },
    costUsd: 0,
    createdAt: now,
    startedAt: null,
    endedAt: null,
  }),
  message: now => ({ createdAt: now }),
  'tool-call': () => ({
    state: 'proposed',
    result: null,
    error: null,
    trimmed: false,
    outputHandle: null,
  }),
  tool: () => ({}),
  rule: () => ({}),
  skill: () => ({ version: 1 }),
  agent: () => ({}),
  provider: () => ({}),
  'mcp-server': () => ({}),
  hook: () => ({}),
  livery: () => ({}),
  approval: () => ({ state: 'pending', options: null }),
  budget: () => ({ used: { ...NO_USAGE, costUsd: 0, steps: 0 } }),
  attachment: now => ({ size: null, url: null, createdAt: now }),
}

const FINAL_TURN_STATES: readonly TurnState[] = ['done', 'error', 'cancelled']

/** The read-only attributes that change on each update. */
const UPDATED: {
  [T in ResourceType]?: (
    now: string,
    before: AttributesOf[T],
    next: AttributesOf[T],
  ) => Partial<AttributesOf[T]>
} = {
  session: now => ({ updatedAt: now }),
  skill: (_now, before) => ({ version: before.version + 1 }),
  // The time that the turn left `pending`, and the time that it got to a final state.
  turn: (now, before, next) => ({
    startedAt: before.startedAt ?? (next.state === 'pending' ? null : now),
    endedAt: before.endedAt ?? (FINAL_TURN_STATES.includes(next.state) ? now : null),
  }),
}

/** A change to a resource, for the listeners of `onChange`. */
export interface ResourceChange {
  op: 'create' | 'update' | 'delete'
  type: ResourceType
  id: string
}

/**
 * A check that the service runs before it keeps a create or an update. It throws a
 * ResourceError to refuse the change. A rule must not change the resource that it checks: that
 * change would wait for the end of the rule.
 */
export type ResourceRule = <T extends ResourceType>(
  type: T,
  next: RecordOf<T>,
  before: RecordOf<T> | null,
) => void | Promise<void>

export interface ResourcesOptions {
  store?: RecordStore
  /** The time of each change. Default: the system clock. */
  clock?: () => Date
  /** Makes the id of a new resource when the body has none. Default: a random UUID. */
  ids?: () => string
  /** More checks, as the rules of the registry. */
  rules?: ResourceRule[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The identifiers of a relationship value: `{ data: … }` with one, many or none. */
function identifiersOf(value: unknown): { type: string; id: string }[] {
  if (!isObject(value)) return []
  const data = value['data']
  const list: unknown[] = Array.isArray(data) ? data : data === null ? [] : [data]
  return list.flatMap(item =>
    isObject(item) && typeof item['type'] === 'string' && typeof item['id'] === 'string'
      ? [{ type: item['type'], id: item['id'] }]
      : [],
  )
}

/** The entries of the relationships of a record. */
function relationshipEntries(record: { relationships?: object }): [string, unknown][] {
  return Object.entries(record.relationships ?? {})
}

export class Resources {
  readonly store: RecordStore
  readonly #clock: () => Date
  readonly #ids: () => string
  readonly #rules: ResourceRule[]
  readonly #listeners = new Set<(change: ResourceChange) => void>()
  /** The last write of each resource that has a write now, by `<type>/<id>`. */
  readonly #writes = new Map<string, Promise<unknown>>()

  constructor(options: ResourcesOptions = {}) {
    this.store = options.store ?? new MemoryRecordStore()
    this.#clock = options.clock ?? (() => new Date())
    this.#ids = options.ids ?? (() => globalThis.crypto.randomUUID())
    this.#rules = options.rules ?? []
  }

  /** The current time, as ISO 8601. */
  now(): string {
    return this.#clock().toISOString()
  }

  /** Calls `listener` after each change. Returns a function that stops it. */
  onChange(listener: (change: ResourceChange) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** The resources of `type`. With `filter`, only the resources with those relationships. */
  async list<T extends ResourceType>(
    type: T,
    filter: RelationshipFilter = {},
  ): Promise<RecordOf<T>[]> {
    const records = await this.store.list(type)
    const wanted = Object.entries(filter)
    if (wanted.length === 0) return records
    return records.filter(record => {
      const relationships = new Map(relationshipEntries(record))
      return wanted.every(([name, id]) =>
        identifiersOf(relationships.get(name)).some(identifier => identifier.id === id),
      )
    })
  }

  async get<T extends ResourceType>(type: T, id: string): Promise<RecordOf<T> | null> {
    return this.store.get(type, id)
  }

  /** The resource, or a `not-found` error. */
  async find<T extends ResourceType>(type: T, id: string): Promise<RecordOf<T>> {
    const record = await this.store.get(type, id)
    if (record === null) throw new ResourceError('not-found', `No ${type} has the id ${id}.`)
    return record
  }

  /** Creates a resource from a JSON:API body (a client request). */
  async create<T extends ResourceType>(type: T, body: unknown): Promise<RecordOf<T>> {
    const data = checkWrite(type, body)
    const { id } = data
    if (id === undefined) return this.insert(type, data)
    return this.#inOrder(type, id, async () => {
      if ((await this.store.get(type, id)) !== null)
        throw new ResourceError('conflict', `A ${type} with the id ${id} exists.`, '/data/id')
      return this.insert(type, data)
    })
  }

  /**
   * Runs the writes of one resource one after the other. Each write reads the record first, so
   * two writes at the same time would lose a change. The order is for this process only.
   */
  #inOrder<R>(type: ResourceType, id: string, write: () => Promise<R>): Promise<R> {
    const key = `${type}/${id}`
    const run = this.#writes.get(key)?.then(write, write) ?? write()
    this.#writes.set(key, run)
    const clear = () => {
      if (this.#writes.get(key) === run) this.#writes.delete(key)
    }
    run.then(clear, clear)
    return run
  }

  /**
   * Creates a resource from trusted data (the server). It can set the read-only attributes,
   * and it runs the same checks of the attributes.
   */
  async insert<T extends ResourceType>(
    type: T,
    data: Omit<WriteData<T>, 'type' | 'attributes'> & { attributes?: Partial<AttributesOf[T]> },
  ): Promise<RecordOf<T>> {
    const now = this.now()
    const attributes = checkAttributes(type, {
      // A copy: the caller gets the record, and can change its lists.
      ...structuredClone(DEFAULTS[type]),
      ...CREATED[type](now),
      ...data.attributes,
    })
    const record: RecordOf<T> = {
      type,
      id: data.id ?? this.#ids(),
      attributes,
      relationships: data.relationships ?? {},
    }
    await this.#keep(record, null, 'create')
    return record
  }

  /** Changes a resource from a JSON:API body (a client request). */
  async update<T extends ResourceType>(type: T, id: string, body: unknown): Promise<RecordOf<T>> {
    const data = checkWrite(type, body)
    if (data.id !== undefined && data.id !== id)
      throw new ResourceError('conflict', `The id must be ${id}.`, '/data/id')
    return this.patch(type, id, data.attributes ?? {}, data.relationships)
  }

  /** Changes a resource from trusted data (the server). It can set the read-only attributes. */
  async patch<T extends ResourceType>(
    type: T,
    id: string,
    attributes: Partial<AttributesOf[T]>,
    relationships?: RelationshipsOf<T>,
  ): Promise<RecordOf<T>> {
    return this.#inOrder(type, id, () => this.#change(type, id, attributes, relationships))
  }

  async #change<T extends ResourceType>(
    type: T,
    id: string,
    attributes: Partial<AttributesOf[T]>,
    relationships: RelationshipsOf<T> | undefined,
  ): Promise<RecordOf<T>> {
    const before = await this.find(type, id)
    const updated = UPDATED[type]
    const merged = { ...before.attributes, ...attributes }
    const next: RecordOf<T> = {
      type,
      id,
      attributes: checkAttributes(type, {
        ...merged,
        ...updated?.(this.now(), before.attributes, merged),
      }),
      relationships: { ...before.relationships, ...relationships },
    }
    await this.#keep(next, before, 'update')
    return next
  }

  /** Deletes a resource. False when no resource has this id. */
  async delete(type: ResourceType, id: string): Promise<boolean> {
    return this.#inOrder(type, id, async () => {
      const deleted = await this.store.delete(type, id)
      if (deleted) this.#emit({ op: 'delete', type, id })
      return deleted
    })
  }

  /**
   * Checks that each new identifier of a record exists. An identifier that the record had before
   * can name a deleted resource, so a tool call can still end when its tool is gone.
   */
  async #checkLinks(
    record: { relationships?: object },
    before: { relationships?: object } | null,
  ): Promise<void> {
    const old = new Map(relationshipEntries(before ?? {}))
    for (const [name, value] of relationshipEntries(record)) {
      const kept = identifiersOf(old.get(name)).map(({ type, id }) => `${type}/${id}`)
      for (const { type, id } of identifiersOf(value))
        if (!kept.includes(`${type}/${id}`) && !(await this.#exists(type, id)))
          throw new ResourceError(
            'invalid',
            `No ${type} has the id ${id}.`,
            `/data/relationships/${name}`,
          )
    }
  }

  async #keep<T extends ResourceType>(
    record: RecordOf<T>,
    before: RecordOf<T> | null,
    op: 'create' | 'update',
  ): Promise<void> {
    await this.#checkLinks(record, before)
    for (const rule of this.#rules) await rule(record.type, record, before)
    await this.store.put(record)
    this.#emit({ op, type: record.type, id: record.id })
  }

  async #exists(type: string, id: string): Promise<boolean> {
    const resourceType = RESOURCE_TYPES.find(candidate => candidate === type)
    return resourceType !== undefined && (await this.store.get(resourceType, id)) !== null
  }

  #emit(change: ResourceChange) {
    for (const listener of this.#listeners) listener(change)
  }
}

// The JSON:API client of the CLI (docs/protocol.md section 1). Each command uses it to talk to a
// Foreman server with a base URL and a bearer token. The `fetch` is injected, so the tests send
// each request to a server in process.
import { MEDIA_TYPE, PROTOCOL_VERSION, VERSION_HEADER, resourcePath } from '@foreman-ts/protocol'
import type { JsonValue, ResourceType } from '@foreman-ts/protocol'

/** The `fetch` of the CLI. The global `fetch` is one. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

/** The type and the id of a resource. */
export interface Ref {
  type: string
  id: string
}

/** A JSON:API relationship: only its `data`. */
export interface ApiRelationship {
  data: Ref | Ref[] | null
}

/** A resource object that the server sends. */
export interface ApiRecord {
  type: string
  id: string
  attributes: Record<string, JsonValue>
  relationships?: Record<string, ApiRelationship>
}

/** One JSON:API error object. */
export interface ApiErrorObject {
  status?: string
  code?: string
  title?: string
  detail?: string
  source?: { pointer?: string; header?: string; parameter?: string }
}

/** An answer of the server that is not 2xx. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined
  readonly errors: ApiErrorObject[]

  constructor(status: number, errors: ApiErrorObject[], request: string) {
    const first = errors[0]
    const where = first?.source?.pointer ?? first?.source?.header
    const text =
      first === undefined
        ? `The server answered ${status} to ${request}.`
        : `${first.detail ?? first.title ?? 'Error'}${where === undefined ? '' : ` (${where})`}`
    super(text)
    this.name = 'ApiError'
    this.status = status
    this.code = first?.code
    this.errors = errors
  }

  override toString(): string {
    return `${this.status} ${this.code ?? 'error'}: ${this.message}`
  }
}

export interface ForemanApiOptions {
  /** The origin of the server, as `http://localhost:4000`. */
  baseUrl: string
  /** The bearer token. */
  token?: string
  fetch?: Fetch
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function refOf(value: unknown): Ref | null {
  return isObject(value) && typeof value['type'] === 'string' && typeof value['id'] === 'string'
    ? { type: value['type'], id: value['id'] }
    : null
}

/** A JSON value of an unknown parsed value. JSON.parse gives only JSON values. */
function jsonOf(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(jsonOf)
  if (!isObject(value)) return null
  const out: Record<string, JsonValue> = {}
  for (const [key, item] of Object.entries(value)) out[key] = jsonOf(item)
  return out
}

/** The relationship of a JSON:API value, or null when it has no `data`. */
function relationshipOf(relationship: unknown): ApiRelationship | null {
  if (!isObject(relationship) || !('data' in relationship)) return null
  const data = relationship['data']
  if (Array.isArray(data)) return { data: data.flatMap(item => refOf(item) ?? []) }
  return { data: data === null ? null : refOf(data) }
}

/** The relationships of a resource object. */
function relationshipsOf(source: Record<string, unknown>): Record<string, ApiRelationship> {
  const relationships: Record<string, ApiRelationship> = {}
  for (const [name, relationship] of Object.entries(source)) {
    const parsed = relationshipOf(relationship)
    if (parsed !== null) relationships[name] = parsed
  }
  return relationships
}

/** The resource object of a value, or null when it is not one. */
export function recordOf(value: unknown): ApiRecord | null {
  const ref = refOf(value)
  if (ref === null || !isObject(value)) return null
  const attributes: Record<string, JsonValue> = {}
  if (isObject(value['attributes']))
    for (const [key, item] of Object.entries(value['attributes'])) attributes[key] = jsonOf(item)
  const record: ApiRecord = { ...ref, attributes }
  if (isObject(value['relationships']))
    record.relationships = relationshipsOf(value['relationships'])
  return record
}

/** The fields of `keys` that are texts. */
function textsOf<K extends string>(source: Record<string, unknown>, keys: readonly K[]) {
  const out: Partial<Record<K, string>> = {}
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string') out[key] = value
  }
  return out
}

function errorsOf(body: unknown): ApiErrorObject[] {
  if (!isObject(body) || !Array.isArray(body['errors'])) return []
  return body['errors'].filter(isObject).map(error => {
    const out: ApiErrorObject = textsOf(error, ['status', 'code', 'title', 'detail'])
    const source = error['source']
    if (isObject(source)) out.source = textsOf(source, ['pointer', 'header', 'parameter'])
    return out
  })
}

/** The value of JSON text. An empty body, or a body that is not JSON, gives null. */
function parsedOrNull(text: string): unknown {
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Why a request did not reach the server. */
function reasonOf(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
  // A host name with two addresses gives one error for each, in an error with no message.
  if (cause instanceof AggregateError && cause.message === '')
    return cause.errors.map(reasonOf).join(', ')
  return cause instanceof Error ? cause.message : String(cause)
}

/** The JSON:API client. */
export class ForemanApi {
  readonly baseUrl: string
  readonly token: string | undefined
  readonly fetch: Fetch

  constructor(options: ForemanApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  }

  /** The headers of each request. */
  headers(body = false): Record<string, string> {
    return {
      accept: MEDIA_TYPE,
      [VERSION_HEADER]: String(PROTOCOL_VERSION),
      ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
      ...(body ? { 'content-type': MEDIA_TYPE } : {}),
    }
  }

  /** Sends one request. It gives the parsed body, or null for 204. 404 gives undefined. */
  async request(
    method: string,
    path: string,
    body?: unknown,
    options: { notFound?: 'null' } = {},
  ): Promise<unknown> {
    const init: RequestInit = { method, headers: this.headers(body !== undefined) }
    if (body !== undefined) init.body = JSON.stringify(body)
    const response = await this.#send(path, init)
    const parsed = parsedOrNull(await response.text())
    if (response.status === 404 && options.notFound === 'null') return undefined
    if (!response.ok) throw new ApiError(response.status, errorsOf(parsed), `${method} ${path}`)
    return parsed
  }

  /** Sends a request. A server that does not answer gives an error with its URL and the cause. */
  async #send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(`${this.baseUrl}${path}`, init)
    } catch (error) {
      throw new Error(`The CLI cannot reach the server ${this.baseUrl}: ${reasonOf(error)}`, {
        cause: error,
      })
    }
  }

  #record(body: unknown, request: string): ApiRecord {
    const record = isObject(body) ? recordOf(body['data']) : null
    if (record === null) throw new Error(`The answer to ${request} has no resource.`)
    return record
  }

  /** The resources of a type. `filter` gives `filter[<relationship>]=<id>`. */
  async list(type: ResourceType, filter: Record<string, string> = {}): Promise<ApiRecord[]> {
    const query = Object.entries(filter)
      .map(([name, id]) => `filter[${encodeURIComponent(name)}]=${encodeURIComponent(id)}`)
      .join('&')
    const path = resourcePath(type) + (query === '' ? '' : `?${query}`)
    const body = await this.request('GET', path)
    const data = isObject(body) ? body['data'] : undefined
    if (!Array.isArray(data)) throw new Error(`The answer to GET ${path} has no list.`)
    return data.flatMap(item => recordOf(item) ?? [])
  }

  /** One resource, or null when no resource has the id. */
  async get(type: ResourceType, id: string): Promise<ApiRecord | null> {
    const path = resourcePath(type, id)
    const body = await this.request('GET', path, undefined, { notFound: 'null' })
    return body === undefined ? null : this.#record(body, `GET ${path}`)
  }

  /** The resource with this id, or else the resource with this name, or null. */
  async find(type: ResourceType, idOrName: string): Promise<ApiRecord | null> {
    const byId = await this.get(type, idOrName)
    if (byId !== null) return byId
    const all = await this.list(type)
    return all.find(record => record.attributes['name'] === idOrName) ?? null
  }

  async create(
    type: ResourceType,
    attributes: Record<string, JsonValue>,
    relationships?: Record<string, ApiRelationship>,
  ): Promise<ApiRecord> {
    const path = resourcePath(type)
    const data = { type, attributes, ...(relationships === undefined ? {} : { relationships }) }
    return this.#record(await this.request('POST', path, { data }), `POST ${path}`)
  }

  async update(
    type: ResourceType,
    id: string,
    attributes: Record<string, JsonValue>,
    relationships?: Record<string, ApiRelationship>,
  ): Promise<ApiRecord> {
    const path = resourcePath(type, id)
    const data = {
      type,
      id,
      attributes,
      ...(relationships === undefined ? {} : { relationships }),
    }
    return this.#record(await this.request('PATCH', path, { data }), `PATCH ${path}`)
  }

  /** The id of the user of the token: `GET /foreman/whoami`. */
  async whoami(): Promise<string> {
    const body = await this.request('GET', '/foreman/whoami')
    const id = isObject(body) && isObject(body['data']) ? body['data']['id'] : undefined
    if (typeof id !== 'string') throw new Error('The answer to GET /foreman/whoami has no id.')
    return id
  }

  /** Stops a turn: `POST /foreman/turns/{id}/stop`, with no body. */
  async stopTurn(id: string): Promise<void> {
    await this.request('POST', `/foreman/turns/${encodeURIComponent(id)}/stop`)
  }

  async remove(type: ResourceType, id: string): Promise<void> {
    await this.request('DELETE', resourcePath(type, id))
  }
}

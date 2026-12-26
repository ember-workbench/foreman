// The HTTP API: the JSON:API resources of the OpenAPI document under `/foreman`
// (docs/protocol.md). Each request goes through these steps, in order: the version, the token,
// the rate limit, the media type, and the `authorize` hook.
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Context } from 'hono'
import {
  ERROR_CODES,
  MEDIA_TYPE,
  RESOURCES,
  RESOURCE_TYPES,
  SUPPORTED_VERSIONS,
  VERSION_HEADER,
  errorDocument,
  negotiateVersion,
  parseVersionHeader,
  resourcePath,
} from '@foreman-ts/protocol'
import type {
  ErrorCode,
  ErrorObject,
  JsonValue,
  RelationshipDefinition,
  ResourceType,
} from '@foreman-ts/protocol'
import { ResourceError, checkWrite, isRegistryKind } from '@foreman-ts/registry'
import type { RecordOf, RelationshipFilter, Resources } from '@foreman-ts/registry'
import { bearerToken } from './auth'
import type { Action, Authenticate, Authorize, Principal } from './auth'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import type { Span, Tracer } from '@opentelemetry/api'
import type { RateLimiter } from './rate-limit'
import type { AttachmentStore } from './attachments'
import type { SessionRuntime } from './runtime'
import { defaultTracer } from './telemetry'

export interface HttpOptions {
  resources: Resources
  runtime: SessionRuntime
  authenticate: Authenticate
  authorize: Authorize
  limiter: RateLimiter
  /** Where the bytes of the attachments stay. */
  attachments: AttachmentStore
  /** The largest attachment, in bytes. A larger upload gets 422. */
  maxAttachmentBytes: number
  /** The tracer of the span of each request. Default: the global tracer. */
  tracer?: Tracer
  onError?(error: unknown): void
}

type Env = { Variables: { principal: Principal; span: Span } }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A JSON:API answer. */
function jsonApi(c: Context, body: unknown, status: 200 | 201 = 200, headers = {}): Response {
  return c.body(JSON.stringify(body), status, { 'content-type': MEDIA_TYPE, ...headers })
}

/** A JSON:API error answer with one error of `code`. */
export function problem(
  c: Context,
  code: ErrorCode,
  detail?: string,
  extra: { source?: ErrorObject['source']; headers?: Record<string, string> } = {},
): Response {
  const { source, headers = {} } = extra
  return c.body(JSON.stringify(errorDocument(code, detail, source)), ERROR_CODES[code], {
    'content-type': MEDIA_TYPE,
    ...headers,
  })
}

/** A record of the store, of any type. */
type StoredRecord = {
  type: ResourceType
  id: string
  attributes: object
  relationships?: Record<string, unknown>
}

type Identifier = { type: ResourceType; id: string }

/**
 * A resource object for an answer: the record, its self link, and the related link of each
 * relationship (ADR 0106). In links mode, WarpDrive needs the related link.
 */
function present(record: StoredRecord) {
  const self = resourcePath(record.type, record.id)
  const relationships = Object.fromEntries(
    Object.entries(record.relationships ?? {}).map(([name, value]) => [
      name,
      { ...(isObject(value) ? value : {}), links: { related: `${self}/${name}` } },
    ]),
  )
  return {
    ...record,
    ...(record.relationships === undefined ? {} : { relationships }),
    links: { self },
  }
}

/** The identifiers of the relationship `name` of a record: a list, one, or null. */
function linkageOf(record: StoredRecord, name: string): Identifier[] | Identifier | null {
  const value = record.relationships?.[name]
  const data = isObject(value) ? value['data'] : undefined
  if (Array.isArray(data)) return data as Identifier[]
  return isObject(data) ? (data as Identifier) : null
}

/** The `filter[<relationship>]=<id>` parameters of a list. */
function filterOf(url: string): RelationshipFilter {
  const filter: RelationshipFilter = {}
  for (const [key, value] of new URL(url).searchParams) {
    const match = /^filter\[([\w-]+)\]$/.exec(key)
    if (match?.[1] !== undefined) filter[match[1]] = value
  }
  return filter
}

/** The largest page of a list (ADR 0132). A list with no `page[size]` has each resource. */
const MAX_PAGE_SIZE = 1000

const isPageSize = (size: string) => /^\d+$/.test(size) && +size >= 1 && +size <= MAX_PAGE_SIZE

/**
 * A page of `records` in the order of the store, with the rules of Ruby and Python (ADR 0196):
 * the records after the id `after` (none when no record has it), at most `size` of them, and the
 * cursor of the next page when more records exist.
 */
function pageOf<T extends { id: string }>(
  records: T[],
  after: string | null,
  size: number | null,
): { records: T[]; next: string | null } {
  let rest = records
  if (after !== null) {
    const at = records.findIndex(record => record.id === after)
    rest = at === -1 ? [] : records.slice(at + 1)
  }
  if (size === null || rest.length <= size) return { records: rest, next: null }
  const page = rest.slice(0, size)
  return { records: page, next: page[page.length - 1]?.id ?? null }
}

/** The id of a to-one relationship of a JSON:API body, or undefined. */
function relatedId(body: unknown, name: string): string | undefined {
  if (!isObject(body) || !isObject(body['data'])) return undefined
  const relationships = body['data']['relationships']
  if (!isObject(relationships) || !isObject(relationships[name])) return undefined
  const data = relationships[name]['data']
  return isObject(data) && typeof data['id'] === 'string' ? data['id'] : undefined
}

/** The ids of a to-many relationship of a JSON:API body, or undefined. */
function relatedIds(body: unknown, name: string): string[] | undefined {
  if (!isObject(body) || !isObject(body['data'])) return undefined
  const relationships = body['data']['relationships']
  if (!isObject(relationships) || !isObject(relationships[name])) return undefined
  const data = relationships[name]['data']
  if (!Array.isArray(data)) return undefined
  return data.flatMap(item =>
    isObject(item) && typeof item['id'] === 'string' ? [item['id']] : [],
  )
}

/** The writable attributes of a JSON:API body. */
function attributesOf(body: unknown): Record<string, unknown> {
  if (!isObject(body) || !isObject(body['data']) || !isObject(body['data']['attributes'])) return {}
  return body['data']['attributes']
}

/** The handlers of one resource type. The default handlers use the resource service. */
interface TypeHandlers {
  create(body: unknown, principal: Principal, span: Span): Promise<StoredRecord>
  update(id: string, body: unknown, principal: Principal): Promise<StoredRecord>
  remove(id: string): Promise<boolean>
}

function serverMade(type: ResourceType): never {
  throw new ResourceError('invalid', `Only the server makes a ${type}.`, '/data/type')
}

/** The runtime holds the machine of a session, so its mode changes there too. */
function sessionHandlers({ resources, runtime, attachments }: HttpOptions): TypeHandlers {
  return {
    async create(body) {
      const session = await resources.create('session', body)
      await runtime.opened(session)
      return resources.find('session', session.id)
    },
    async update(id, body) {
      const before = await resources.find('session', id)
      const mode = attributesOf(body)['mode']
      const changesMode = mode !== undefined && mode !== before.attributes.mode
      if (changesMode && !(await runtime.machineOf(id)).can.setMode)
        throw new ResourceError(
          'invalid',
          'The mode can change only when the session is idle.',
          '/data/attributes/mode',
        )
      const session = await resources.update('session', id, body)
      if (changesMode) await runtime.changeMode(id, session.attributes.mode)
      return resources.find('session', id)
    },
    async remove(id) {
      if ((await resources.get('session', id)) === null) return false
      await runtime.closed(id)
      await deleteSessionResources(resources, attachments, id)
      return resources.delete('session', id)
    },
  }
}

/**
 * Sends a turn or a message that a route made or changed to the feed of its session, when the
 * principal can read the session.
 */
async function publish(
  { authorize, runtime }: HttpOptions,
  record: RecordOf<'turn'> | RecordOf<'message'>,
  sessionId: string,
  principal: Principal,
): Promise<void> {
  if (!(await authorize(principal, 'read', { type: 'session', id: sessionId }))) return
  runtime.publish(record, sessionId)
}

/** A new agent turn runs. A user turn is done at once. */
function turnHandlers(options: HttpOptions): TypeHandlers {
  const { resources, runtime } = options
  return {
    async create(body, principal, span) {
      const { sessionId, agents } = await checkTurnBody({ resources, runtime }, body, principal)
      const attributes = attributesOf(body)
      if (attributes['author'] === 'agent')
        await checkAgentTurn({ resources, runtime }, { sessionId, attributes, agents })
      const turn = await resources.create('turn', body)
      await publish(options, turn, sessionId, principal)
      if (turn.attributes.author === 'agent') {
        const mode = turn.attributes.mode
        if (mode !== undefined && mode !== null) await runtime.changeMode(sessionId, mode)
        await runtime.startAgentTurn(turn, sessionId, principal.id, {
          ...(agents === undefined || agents.length === 0 ? {} : { agents }),
          link: span.spanContext(),
        })
        return resources.find('turn', turn.id)
      }
      const done = await resources.patch('turn', turn.id, { state: 'done' })
      await publish(options, done, sessionId, principal)
      return done
    },
    update: () => {
      throw new ResourceError('invalid', 'A turn does not change.', '/data/attributes')
    },
    remove: id => resources.delete('turn', id),
  }
}

/** A client adds a message only to its own user turn. */
function messageHandlers(options: HttpOptions): TypeHandlers {
  const { resources } = options
  return {
    async create(body, principal) {
      const turnId = relatedId(body, 'turn')
      if (turnId === undefined)
        throw new ResourceError('invalid', 'A message needs a turn.', '/data/relationships/turn')
      const turn = await resources.get('turn', turnId)
      if (
        turn === null ||
        turn.attributes.author !== 'user' ||
        turn.attributes.authorId !== principal.id
      )
        throw new ResourceError(
          'invalid',
          'A client adds a message only to its own user turn.',
          '/data/relationships/turn',
        )
      if (attributesOf(body)['role'] !== 'user')
        throw new ResourceError(
          'invalid',
          'A client adds only user messages.',
          '/data/attributes/role',
        )
      const message = await resources.create('message', body)
      const session = linkageOf(turn, 'session')
      if (session !== null && !Array.isArray(session))
        await publish(options, message, session.id, principal)
      return message
    },
    update: () => {
      throw new ResourceError(
        'invalid',
        'A message does not change. Edit makes a new turn.',
        '/data/attributes',
      )
    },
    remove: id => resources.delete('message', id),
  }
}

/** A client answers an approval of the server. */
function approvalHandlers({ resources, runtime }: HttpOptions): TypeHandlers {
  return {
    create: () => serverMade('approval'),
    async update(id, body) {
      const approval = await resources.find('approval', id)
      const data = checkWrite('approval', body)
      if (data.id !== undefined && data.id !== id)
        throw new ResourceError('conflict', `The id must be ${id}.`, '/data/id')
      const answer: JsonValue = data.attributes?.answer ?? null
      return runtime.answer(approval, answer)
    },
    remove: id => resources.delete('approval', id),
  }
}

function handlersFor(type: ResourceType, options: HttpOptions): TypeHandlers {
  const { resources, attachments } = options
  const defaults: TypeHandlers = {
    create: body => resources.create(type, body),
    update: (id, body) => resources.update(type, id, body),
    remove: id => resources.delete(type, id),
  }
  switch (type) {
    case 'session':
      return sessionHandlers(options)
    case 'turn':
      return turnHandlers(options)
    case 'message':
      return messageHandlers(options)
    case 'tool-call':
      return {
        create: () => serverMade('tool-call'),
        update: () => serverMade('tool-call'),
        remove: defaults.remove,
      }
    case 'attachment':
      return {
        ...defaults,
        async remove(id) {
          await attachments.delete(id)
          return resources.delete('attachment', id)
        },
      }
    case 'approval':
      return approvalHandlers(options)
    default:
      return defaults
  }
}

/** Deletes the turns, messages, tool calls, approvals and attachments of a session. */
async function deleteSessionResources(
  resources: Resources,
  attachments: AttachmentStore,
  sessionId: string,
) {
  for (const attachment of await resources.list('attachment', { session: sessionId })) {
    await attachments.delete(attachment.id)
    await resources.delete('attachment', attachment.id)
  }
  for (const turn of await resources.list('turn', { session: sessionId })) {
    for (const message of await resources.list('message', { turn: turn.id }))
      await resources.delete('message', message.id)
    for (const call of await resources.list('tool-call', { turn: turn.id }))
      await resources.delete('tool-call', call.id)
    for (const approval of await resources.list('approval', { turn: turn.id }))
      await resources.delete('approval', approval.id)
    await resources.delete('turn', turn.id)
  }
}

/** The identifiers of a relationship of `record`. */
async function relatedIdentifiers(
  resources: Resources,
  relationship: {
    type: ResourceType
    id: string
    name: string
    definition: RelationshipDefinition
  },
  record: StoredRecord,
): Promise<Identifier[]> {
  const { type, id, name, definition } = relationship
  if (definition.many && definition.readOnly && record.relationships?.[name] === undefined)
    return (await resources.list(definition.type, { [type]: id })).map(item => ({
      type: definition.type,
      id: item.id,
    }))
  return [linkageOf(record, name) ?? []].flat()
}

/** The records of the identifiers that the store has. */
async function existingRecords(
  resources: Resources,
  identifiers: Identifier[],
): Promise<StoredRecord[]> {
  const found: StoredRecord[] = []
  for (const item of identifiers) {
    const record: StoredRecord | null = await resources.get(item.type, item.id)
    if (record !== null) found.push(record)
  }
  return found
}

/** Checks the session and the author of a new turn. */
async function checkTurnBody(
  deps: { resources: Resources; runtime: SessionRuntime },
  body: unknown,
  principal: Principal,
): Promise<{ sessionId: string; agents: string[] | undefined }> {
  const { resources, runtime } = deps
  const sessionId = relatedId(body, 'session')
  if (sessionId === undefined)
    throw new ResourceError('invalid', 'A turn needs a session.', '/data/relationships/session')
  const attributes = attributesOf(body)
  if (attributes['author'] === 'user' && attributes['authorId'] !== principal.id)
    throw new ResourceError(
      'invalid',
      'The authorId of a user turn is the id of the user.',
      '/data/attributes/authorId',
    )
  if ((await resources.get('session', sessionId)) === null)
    throw new ResourceError(
      'invalid',
      `No session has the id ${sessionId}.`,
      '/data/relationships/session',
    )
  if (await runtime.isBusy(sessionId))
    throw new ResourceError('session-busy', 'An agent turn of the session runs.')
  return { sessionId, agents: relatedIds(body, 'agents') }
}

/** Checks that the session can take an agent turn. */
async function checkAgentTurn(
  deps: { resources: Resources; runtime: SessionRuntime },
  turn: { sessionId: string; attributes: Record<string, unknown>; agents: string[] | undefined },
): Promise<void> {
  const { resources, runtime } = deps
  const { sessionId, attributes, agents } = turn
  const machine = await runtime.machineOf(sessionId)
  if (!machine.can.submit)
    throw new ResourceError('conflict', 'The session is not ready for an agent turn.')
  const agentId = attributes['authorId']
  if (typeof agentId === 'string' && (await resources.get('agent', agentId)) === null)
    throw new ResourceError(
      'invalid',
      `No agent has the id ${agentId}.`,
      '/data/attributes/authorId',
    )
  if (agents !== undefined && agents.length > 0 && agents[0] !== agentId)
    throw new ResourceError(
      'invalid',
      'The authorId of a multi-agent turn is the first agent.',
      '/data/attributes/authorId',
    )
  await runtime.checkBudget(sessionId)
}

/** Negotiates the version. A refusal is the answer; null means that the request goes on. */
function checkVersion(c: Context<Env>): Response | null {
  const versions = parseVersionHeader(c.req.header(VERSION_HEADER))
  if (versions === null)
    return problem(c, 'bad-request', `${VERSION_HEADER} must be a list of versions.`, {
      source: { header: VERSION_HEADER },
    })
  const version = negotiateVersion(versions)
  if (version === null)
    return problem(
      c,
      'unsupported-version',
      `This server supports the versions ${SUPPORTED_VERSIONS.join(', ')}.`,
      { source: { header: VERSION_HEADER } },
    )
  c.header(VERSION_HEADER, String(version))
  return null
}

/** Authenticates the bearer token and sets the principal. */
async function checkPrincipal(
  c: Context<Env>,
  authenticate: Authenticate,
): Promise<Response | null> {
  const token = bearerToken(c.req.header('authorization'))
  const principal = token === null ? null : await authenticate(token)
  if (principal === null)
    return problem(
      c,
      'unauthenticated',
      token === null ? 'The request has no bearer token.' : 'The server refuses the token.',
      { headers: { 'www-authenticate': 'Bearer' } },
    )
  c.set('principal', principal)
  return null
}

/** Checks the rate limit of the principal. */
async function checkLimit(c: Context<Env>, limiter: RateLimiter): Promise<Response | null> {
  const plural = c.req.path.split('/')[2] ?? ''
  const type = RESOURCE_TYPES.find(candidate => RESOURCES[candidate].plural === plural)
  const write = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  const scope = write && type !== undefined && isRegistryKind(type) ? 'registry-write' : 'request'
  const decision = await limiter.check(c.get('principal'), scope)
  if (decision.ok) return null
  return problem(c, 'rate-limited', 'Too many requests.', {
    headers: { 'retry-after': String(decision.retryAfter) },
  })
}

/** Checks the media type of a request body. */
function checkMediaType(c: Context<Env>): Response | null {
  if ((c.req.method !== 'POST' && c.req.method !== 'PATCH') || isActionRoute(c.req.path))
    return null
  const contentType = c.req.header('content-type') ?? ''
  if (contentType.trim() === MEDIA_TYPE) return null
  return problem(c, 'unsupported-media-type', `The body must be ${MEDIA_TYPE}.`, {
    source: { header: 'Content-Type' },
  })
}

/** The answer for a path that has no route. */
export const notFound = (c: Context) =>
  problem(c, 'not-found', `No route for ${c.req.method} ${c.req.path}.`)

/** The Hono app of the HTTP API. */
export function foremanRoutes(options: HttpOptions): Hono<Env> {
  const app = new Hono<Env>()
  const { resources, authenticate, authorize, limiter } = options
  const tracer = options.tracer ?? defaultTracer()

  // One server span for each request (ADR 0065), with the HTTP semantic conventions.
  app.use('/foreman/*', async (c, next) => {
    const { route, type } = routeOf(c.req.path)
    const span = tracer.startSpan(`${c.req.method} ${route}`, {
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': c.req.method,
        'http.route': route,
        'url.path': c.req.path,
        ...(type === undefined ? {} : { 'foreman.resource.type': type }),
      },
    })
    c.set('span', span)
    try {
      await next()
    } finally {
      const status = c.res.status
      span.setAttribute('http.response.status_code', status)
      if (status >= 500) {
        span.setAttribute('error.type', String(status))
        span.setStatus({ code: SpanStatusCode.ERROR })
      }
      span.end()
    }
  })

  app.get('/foreman/version', c => c.json({ versions: [...SUPPORTED_VERSIONS] }))

  app.use('/foreman/*', async (c, next) => {
    const refused = checkVersion(c) ?? (await checkPrincipal(c, authenticate))
    if (refused !== null) return refused
    return (await checkLimit(c, limiter)) ?? checkMediaType(c) ?? next()
  })

  actionRoutes(app, options)

  for (const type of RESOURCE_TYPES) {
    const collection = resourcePath(type)
    const handlers = handlersFor(type, options)
    const allowed = async (c: Context<Env>, action: Action, id?: string) =>
      authorize(c.get('principal'), action, id === undefined ? { type } : { type, id })
    const forbidden = (c: Context<Env>) =>
      problem(c, 'forbidden', 'The authorize hook refuses the request.')

    app.get(collection, async c => {
      if (!(await allowed(c, 'list'))) return forbidden(c)
      const url = new URL(c.req.url)
      const size = url.searchParams.get('page[size]')
      if (size !== null && !isPageSize(size))
        return problem(
          c,
          'bad-request',
          `page[size] must be a whole number from 1 to ${MAX_PAGE_SIZE}.`,
          { source: { parameter: 'page[size]' } },
        )
      // shortcut: the page is cut from the full list of the store; a store query can do it in SQL.
      const all: StoredRecord[] = await resources.list(type, filterOf(c.req.url))
      const { records, next } = pageOf(
        all,
        url.searchParams.get('page[after]'),
        size === null ? null : Number(size),
      )
      if (next === null) return jsonApi(c, { data: records.map(present) })
      const params = new URLSearchParams(url.searchParams)
      params.delete('page[after]')
      params.append('page[after]', next)
      return jsonApi(c, {
        data: records.map(present),
        links: { next: `${collection}?${params.toString()}` },
      })
    })

    app.post(collection, async c => {
      if (!(await allowed(c, 'create'))) return forbidden(c)
      const body = await readBody(c)
      if (body === undefined) return problem(c, 'bad-request', 'The body is not JSON.')
      const record = await handlers.create(body, c.get('principal'), c.get('span'))
      return jsonApi(c, { data: present(record) }, 201, {
        location: resourcePath(type, record.id),
      })
    })

    app.get(`${collection}/:id`, async c => {
      const id = c.req.param('id')
      if (!(await allowed(c, 'read', id))) return forbidden(c)
      const record: StoredRecord = await resources.find(type, id)
      return jsonApi(c, { data: present(record) })
    })

    // The related resources of a relationship (ADR 0106): the target of `links.related`.
    app.get(`${collection}/:id/:relationship`, async (c, next) => {
      const name = c.req.param('relationship')
      const definitions: Record<string, RelationshipDefinition> = RESOURCES[type].relationships
      const definition = definitions[name]
      if (definition === undefined || !Object.hasOwn(definitions, name)) return next()
      const id = c.req.param('id')
      if (!(await allowed(c, 'read', id))) return forbidden(c)
      const record: StoredRecord = await resources.find(type, id)
      // A read-only to-many (`turn.messages`) is not in the record: its resources name the owner.
      const identifiers = await relatedIdentifiers(
        resources,
        { type, id, name, definition },
        record,
      )
      for (const item of identifiers)
        if (!(await authorize(c.get('principal'), 'read', item))) return forbidden(c)
      const related = await existingRecords(resources, identifiers)
      if (definition.many) return jsonApi(c, { data: related.map(present) })
      const [one] = related
      return jsonApi(c, { data: one === undefined ? null : present(one) })
    })

    app.patch(`${collection}/:id`, async c => {
      const id = c.req.param('id')
      if (!(await allowed(c, 'update', id))) return forbidden(c)
      const body = await readBody(c)
      if (body === undefined) return problem(c, 'bad-request', 'The body is not JSON.')
      return jsonApi(c, { data: present(await handlers.update(id, body, c.get('principal'))) })
    })

    app.delete(`${collection}/:id`, async c => {
      const id = c.req.param('id')
      if (!(await allowed(c, 'delete', id))) return forbidden(c)
      if (!(await handlers.remove(id)))
        return problem(c, 'not-found', `No ${type} has the id ${id}.`)
      return c.body(null, 204)
    })
  }

  app.notFound(notFound)

  app.onError((error, c) => {
    if (error instanceof ResourceError)
      return problem(
        c,
        error.code,
        error.message,
        error.pointer === undefined ? {} : { source: { pointer: error.pointer } },
      )
    options.onError?.(error)
    return c.body(JSON.stringify({ errors: [{ status: '500', title: 'Internal error' }] }), 500, {
      'content-type': MEDIA_TYPE,
    })
  })

  return app
}

/** The routes that are not resources, and take no JSON:API body: stop and upload (ADR 0101). */
const ACTION_ROUTE = /^\/foreman\/(turns\/[^/]+\/stop|attachments\/[^/]+\/content)$/

const isActionRoute = (path: string) => ACTION_ROUTE.test(path)

/** Whoami, the stop of a turn, and the content of an attachment (ADR 0101). */
function actionRoutes(app: Hono<Env>, options: HttpOptions): void {
  const { resources, runtime, authorize, attachments } = options
  const forbidden = (c: Context<Env>) =>
    problem(c, 'forbidden', 'The authorize hook refuses the request.')

  app.get('/foreman/whoami', c =>
    jsonApi(c, { data: { type: 'principal', id: c.get('principal').id } }),
  )

  app.post('/foreman/turns/:id/stop', async c => {
    const id = c.req.param('id')
    if (!(await authorize(c.get('principal'), 'update', { type: 'turn', id }))) return forbidden(c)
    return jsonApi(c, { data: present(await runtime.stopTurn(id)) })
  })

  const limit = options.maxAttachmentBytes
  const tooLarge = (c: Context) =>
    problem(c, 'invalid', `The file is larger than ${limit} bytes.`, {
      source: { pointer: '/data' },
    })
  // The body limit stops the read of a large body, also of a body with no Content-Length.
  const limited = bodyLimit({ maxSize: limit, onError: tooLarge })

  app.post('/foreman/attachments/:id/content', async (c, next) => {
    const id = c.req.param('id')
    if (!(await authorize(c.get('principal'), 'update', { type: 'attachment', id })))
      return forbidden(c)
    const attachment = await resources.find('attachment', id)
    if (attachment.attributes.size !== null)
      return problem(c, 'conflict', 'The attachment has content.')
    return next()
  })

  app.post('/foreman/attachments/:id/content', limited, async c => {
    const id = c.req.param('id')
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (bytes.byteLength > limit) return tooLarge(c)
    await attachments.put(id, bytes)
    const changed = await resources.patch('attachment', id, {
      size: bytes.byteLength,
      url: `${resourcePath('attachment', id)}/content`,
    })
    return jsonApi(c, { data: present(changed) })
  })

  app.get('/foreman/attachments/:id/content', async c => {
    const id = c.req.param('id')
    if (!(await authorize(c.get('principal'), 'read', { type: 'attachment', id })))
      return forbidden(c)
    const attachment = await resources.find('attachment', id)
    const bytes = await attachments.get(id)
    if (bytes === null) return problem(c, 'not-found', `The attachment ${id} has no content.`)
    return c.body(bytes, 200, { 'content-type': attachment.attributes.mediaType })
  })
}

/** The route of a path (`/foreman/sessions/{id}`) and its resource type, for the span. */
function routeOf(path: string): { route: string; type: ResourceType | undefined } {
  const [, base, plural, id, ...rest] = path.split('/')
  const type = RESOURCE_TYPES.find(candidate => RESOURCES[candidate].plural === plural)
  if (base !== 'foreman' || type === undefined || rest.length > 0)
    return { route: path === '/foreman/version' ? path : '/foreman/*', type: undefined }
  return { route: `/foreman/${plural}${id === undefined || id === '' ? '' : '/{id}'}`, type }
}

/** The JSON of the body, or undefined when it is not JSON. */
async function readBody(c: Context): Promise<unknown> {
  try {
    const value: unknown = JSON.parse(await c.req.text())
    return value
  } catch {
    return undefined
  }
}

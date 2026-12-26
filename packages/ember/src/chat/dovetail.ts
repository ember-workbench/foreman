// The real chat connection (ADR 0033): the session events and the resources come over Dovetail,
// and the commands go to the JSON:API of the server.
//
// - The feed. The SyncClient of @dovetail-ts/core puts the store feed of each room in its
//   StoreSink. `feed.sink(inner)` is that sink: it gives each `foreman-event` resource and each
//   session, turn, message, tool-call and approval resource to the chat session, and each op
//   to `inner` (for example `storeSink(store)` of @dovetail-ts/warp-drive, so WarpDrive keeps
//   the resources too).
// - The room. `connect` subscribes to `session:<id>` (ADR 0026), and the state of the
//   SyncClient opens and closes the offline queue of the composer.
// - The commands. A message is a user turn, its message and an agent turn (ADR 0027). An
//   answer is a PATCH of the approval. A tool result is a Dovetail write of a `foreman-event`.
//   The document of each successful create also goes to the chat session, so the new turn
//   shows with no wait for the feed.
//
// This file uses only the shape of the SyncClient, so the package needs no dependency on
// @dovetail-ts/core.
import { API_BASE, MEDIA_TYPE, PROTOCOL_VERSION, VERSION_HEADER } from '@foreman-ts/protocol'
import type { JsonValue, TurnMode } from '@foreman-ts/protocol'
import { MessageKeptError } from './connection.ts'
import type { ChatAttachment, ChatCommand, ChatConnection, ChatSink } from './connection.ts'

/** A JSON:API document of the store feed. */
export interface FeedDocument {
  data?: unknown
  included?: unknown[]
}

/** An op of the store feed: the `StoreOp` of @dovetail-ts/protocol. */
export type FeedOp =
  { op: 'upsert'; document: FeedDocument } | { op: 'delete'; ref: { type: string; id: string } }

/** A sink of the store feed: the `StoreSink` of @dovetail-ts/core. */
export interface FeedSink {
  apply(op: FeedOp): void
}

/** The parts of the state of a SyncClient that the connection reads. */
export interface SyncStateLike {
  /** True when the device is online. */
  online: boolean
  /** `idle`, `connecting`, `open`, `reconnecting`, `offline` or `closed`. */
  connection: string
}

/** The parts of a Dovetail SyncClient that the connection uses. */
export interface SyncClientLike {
  readonly state: SyncStateLike
  onChange(listener: (state: SyncStateLike) => void): () => void
  subscribe(room: string): () => void
  write(room: string, op: FeedOp): Promise<string>
}

export interface ForemanConnectionOptions {
  /** The id of the session. */
  session: string
  /** The id of the user (the principal). It is the `authorId` of the user turns. */
  user: string
  client: SyncClientLike
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The origin of the server. The default is `''` (the same origin). */
  baseUrl?: string
  /** The token of the user, for `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

type CommandOf<T extends ChatCommand['type']> = Extract<ChatCommand, { type: T }>

/** The resource types that the chat session reads. */
const CHAT_TYPES = new Set(['session', 'turn', 'message', 'tool-call', 'approval'])
const EVENT_TYPE = 'foreman-event'
const CLOSED = new Set(['offline', 'reconnecting', 'closed'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `type/id` key of a resource. */
const keyOf = (resource: Record<string, unknown>): string =>
  `${String(resource['type'])}/${String(resource['id'])}`

/** The id of a to-one relationship, or null. */
function related(resource: Record<string, unknown>, name: string): string | null {
  const relationships = resource['relationships']
  if (!isObject(relationships)) return null
  const relationship = relationships[name]
  if (!isObject(relationship) || !isObject(relationship['data'])) return null
  const id = relationship['data']['id']
  return typeof id === 'string' ? id : null
}

/** True when the connection can send now. */
const isOpen = (state: SyncStateLike) => state.online && !CLOSED.has(state.connection)

const ref = (type: string, id: string) => ({ data: { type, id } })

/** The store feed of the chat sessions of one SyncClient. */
export class ForemanFeed {
  readonly #sinks = new Map<string, Set<ChatSink>>()
  /** The session of each turn that the feed saw. */
  readonly #turnSession = new Map<string, string>()
  /** The resources of turns that the feed did not see yet, by turn id. */
  readonly #waiting = new Map<string, Record<string, unknown>[]>()

  /** The `type/id` keys of the resources that came on the feed. */
  readonly #fromFeed = new Set<string>()

  /**
   * The StoreSink to give the SyncClient. Each op goes to `inner` too. The result has the
   * other members of `inner` (for example `peek`).
   */
  sink(): FeedSink
  sink<S extends FeedSink>(inner: S): S
  sink(inner?: FeedSink): FeedSink {
    const route = (op: FeedOp) => {
      this.#remember(op)
      this.#route(op)
    }
    if (inner === undefined) return { apply: route }
    return new Proxy(inner, {
      get(target, key, receiver) {
        if (key !== 'apply') return Reflect.get(target, key, receiver)
        return (op: FeedOp) => {
          route(op)
          target.apply(op)
        }
      },
    })
  }

  /** Gives the events and the resources of a session to `sink`. Returns a function that stops it. */
  attach(session: string, sink: ChatSink): () => void {
    let sinks = this.#sinks.get(session)
    if (sinks === undefined) {
      sinks = new Set()
      this.#sinks.set(session, sinks)
    }
    sinks.add(sink)
    return () => sinks.delete(sink)
  }

  /**
   * Gives the resources of a JSON:API document (the answer of a create) to the sinks of their
   * session, as the feed does. A resource that also comes on the feed changes the same turn.
   * The feed is in order, and the answer of a create can come after a newer state on the feed.
   * Thus this gives only the resources that the feed did not give yet.
   */
  deliver(document: FeedDocument): void {
    const { data, included = [] } = document
    const isNew = (resource: unknown) => !isObject(resource) || !this.#fromFeed.has(keyOf(resource))
    const fresh = Array.isArray(data) ? data.filter(isNew) : isNew(data) ? data : null
    this.#route({ op: 'upsert', document: { data: fresh, included: included.filter(isNew) } })
  }

  /** The chat connection of one session. */
  connection(options: ForemanConnectionOptions): ChatConnection {
    return new ForemanConnection(this, options)
  }

  /** Keeps the keys of the resources of a feed op. */
  #remember(op: FeedOp): void {
    if (op.op !== 'upsert') return
    const { data, included = [] } = op.document
    for (const resource of [...(Array.isArray(data) ? data : [data]), ...included])
      if (isObject(resource)) this.#fromFeed.add(keyOf(resource))
  }

  #route(op: FeedOp): void {
    if (op.op !== 'upsert') return
    const { data, included = [] } = op.document
    const resources = [...(Array.isArray(data) ? data : [data]), ...included].filter(isObject)
    for (const resource of resources) this.#routeResource(resource)
  }

  #routeResource(resource: Record<string, unknown>): void {
    const type = resource['type']
    const id = resource['id']
    if (typeof type !== 'string' || typeof id !== 'string') return
    if (type === EVENT_TYPE) {
      this.#routeEvent(resource)
      return
    }
    if (!CHAT_TYPES.has(type)) return
    if (type === 'session') {
      this.#give(id, resource)
      return
    }
    if (type === 'turn') {
      this.#routeTurn(id, resource)
      return
    }
    this.#routeChild(resource)
  }

  /** Gives an event of a `foreman-event` resource to the sinks of its session. */
  #routeEvent(resource: Record<string, unknown>): void {
    const attributes = resource['attributes']
    const event = isObject(attributes) ? attributes['event'] : undefined
    const session = isObject(event) ? event['session'] : undefined
    if (typeof session === 'string') for (const sink of this.#of(session)) sink.event(event)
  }

  #give(session: string, resource: Record<string, unknown>): void {
    for (const sink of this.#of(session)) sink.resource(resource)
  }

  /** Gives a turn to its session, then gives the resources that waited for the turn. */
  #routeTurn(id: string, resource: Record<string, unknown>): void {
    const session = related(resource, 'session') ?? this.#turnSession.get(id)
    if (session === undefined) return
    this.#turnSession.set(id, session)
    this.#give(session, resource)
    const waiting = this.#waiting.get(id) ?? []
    this.#waiting.delete(id)
    for (const other of waiting) this.#routeResource(other)
  }

  /** Gives a message, tool call or approval to the session of its turn, or keeps it waiting. */
  #routeChild(resource: Record<string, unknown>): void {
    const turn = related(resource, 'turn')
    if (turn === null) return
    const session = this.#turnSession.get(turn)
    if (session === undefined) {
      this.#waiting.set(turn, [...(this.#waiting.get(turn) ?? []), resource])
      return
    }
    this.#give(session, resource)
  }

  #of(session: string): Set<ChatSink> {
    return this.#sinks.get(session) ?? new Set()
  }
}

/** The chat connection of one session: Dovetail for the feed, HTTP for the commands. */
class ForemanConnection implements ChatConnection {
  readonly #feed: ForemanFeed
  readonly #options: ForemanConnectionOptions
  /** The order of the events that this client sends. */
  #seq = 0

  constructor(feed: ForemanFeed, options: ForemanConnectionOptions) {
    this.#feed = feed
    this.#options = options
  }

  get #room(): string {
    return `session:${this.#options.session}`
  }

  connect(sink: ChatSink): () => void {
    const { client } = this.#options
    const detach = this.#feed.attach(this.#options.session, sink)
    const leave = client.subscribe(this.#room)
    sink.online(isOpen(client.state))
    const off = client.onChange(state => sink.online(isOpen(state)))
    return () => {
      off()
      leave()
      detach()
    }
  }

  async send(command: ChatCommand): Promise<void> {
    switch (command.type) {
      case 'message':
      case 'edit':
        await this.#sendUserTurn(command)
        return
      case 'regenerate':
        await this.#agentTurn([command.agent], command.parent)
        return
      case 'stop':
        await this.#stop(command.turn)
        return
      case 'tool-result':
        await this.#sendToolResult(command)
        return
      default:
        await this.#change(command)
    }
  }

  async #stop(turn: string | undefined): Promise<void> {
    if (turn === undefined) throw new Error('No agent turn runs, so nothing stops.')
    await this.#request('POST', `${API_BASE}/turns/${encodeURIComponent(turn)}/stop`)
  }

  /** The commands that are a PATCH of a resource. */
  #change(command: CommandOf<'answer' | 'mode' | 'skill'>): Promise<void> {
    const { session } = this.#options
    switch (command.type) {
      case 'answer':
        return this.#patch('approval', command.approval, { answer: command.answer })
      case 'mode':
        return this.#patch('session', session, { mode: command.mode })
      case 'skill': {
        const { enabled, disabled } = command.skills
        return this.#patch('session', session, { skills: { enabled, disabled } })
      }
    }
  }

  /** Makes the user turn and its message, and then the agent turns. */
  async #sendUserTurn(command: CommandOf<'message' | 'edit'>): Promise<void> {
    const parts: JsonValue[] = [{ type: 'text', text: command.text }]
    if (command.type === 'message') {
      for (const file of command.attachments) {
        parts.push({
          type: 'file',
          name: file.name,
          mediaType: file.mediaType,
          url: file.file === undefined ? file.url : await this.#upload(file, file.file),
        })
      }
    }
    const turn = await this.#create(
      'turn',
      { author: 'user', authorId: this.#options.user },
      {
        session: ref('session', this.#options.session),
        parent: { data: command.parent === null ? null : { type: 'turn', id: command.parent } },
      },
    )
    await this.#create('message', { role: 'user', parts }, { turn: ref('turn', turn) })
    if (command.agents.length === 0) return
    try {
      await this.#agentTurn(command.agents, turn, command.mode)
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      throw new MessageKeptError(text, { cause: error })
    }
  }

  /** Writes the result of a client tool as a `foreman-event` resource. */
  async #sendToolResult(command: CommandOf<'tool-result'>): Promise<void> {
    const { session } = this.#options
    const { type: _type, ...result } = command
    const event = {
      v: PROTOCOL_VERSION,
      session,
      seq: this.#seq++,
      at: new Date().toISOString(),
      type: 'tool.result',
      ...result,
    }
    const id = `${session}:client:${command.toolCall}`
    await this.#options.client.write(this.#room, {
      op: 'upsert',
      document: { data: { type: EVENT_TYPE, id, attributes: { event } } },
    })
  }

  /**
   * POST of an agent turn. With two agents or more, it is one multi-agent turn: the `agents`
   * relationship in order and the `mode` (ADR 0101). The first agent is the author.
   */
  #agentTurn(agents: string[], parent: string | null, mode?: TurnMode): Promise<string> {
    const [first = ''] = agents
    const relationships: Record<string, unknown> = {
      session: ref('session', this.#options.session),
      parent: { data: parent === null ? null : { type: 'turn', id: parent } },
    }
    const attributes: Record<string, JsonValue> = { author: 'agent', authorId: first }
    if (agents.length > 1) {
      relationships['agents'] = { data: agents.map(id => ({ type: 'agent', id })) }
      if (mode !== undefined) attributes['mode'] = mode
    }
    return this.#create('turn', attributes, relationships)
  }

  /** Makes an `attachment` resource, sends its bytes, and resolves with its URL. */
  async #upload(attachment: ChatAttachment, file: Blob): Promise<string> {
    const id = await this.#create(
      'attachment',
      { name: attachment.name, mediaType: attachment.mediaType },
      { session: ref('session', this.#options.session) },
    )
    const path = `${API_BASE}/attachments/${encodeURIComponent(id)}/content`
    const document = await this.#request('POST', path, file, attachment.mediaType)
    const data = isObject(document) ? document['data'] : undefined
    const attributes = isObject(data) ? data['attributes'] : undefined
    const url = isObject(attributes) ? attributes['url'] : undefined
    if (typeof url !== 'string') throw new Error(`The server gave no URL for ${attachment.name}.`)
    return url
  }

  /** POST of a resource. Resolves with the id that the server gave. */
  async #create(
    type: string,
    attributes: Record<string, JsonValue>,
    relationships: Record<string, unknown>,
  ): Promise<string> {
    const document = await this.#request('POST', `${API_BASE}/${type}s`, {
      data: { type, attributes, relationships },
    })
    const data = isObject(document) ? document['data'] : undefined
    const id = isObject(data) ? data['id'] : undefined
    if (typeof id !== 'string') throw new Error(`The server gave no id for the new ${type}.`)
    // A second defense: the turn shows with no wait for the feed of the server.
    if (isObject(document)) this.#feed.deliver(document)
    return id
  }

  async #patch(type: string, id: string, attributes: Record<string, JsonValue>): Promise<void> {
    await this.#request('PATCH', `${API_BASE}/${type}s/${encodeURIComponent(id)}`, {
      data: { type, id, attributes },
    })
  }

  /**
   * Sends a request. A JSON:API body goes as JSON text. With `mediaType`, the body is a file
   * that goes as it is, with that media type. With no body, the request has no body.
   */
  async #request(
    method: string,
    path: string,
    body?: unknown,
    mediaType?: string,
  ): Promise<unknown> {
    const { baseUrl = '', getToken } = this.#options
    const fetch = this.#options.fetch ?? globalThis.fetch.bind(globalThis)
    const init = requestOf(method, body, mediaType)
    const token = await getToken?.()
    if (token !== undefined) init.headers['Authorization'] = `Bearer ${token}`
    const response = await fetch(`${baseUrl}${path}`, init)
    const document = parsed(await response.text())
    if (!response.ok) throw new Error(errorText(document, response.status))
    if (document === undefined)
      throw new Error(`The server answered ${response.status} with no JSON.`)
    return document
  }
}

/** The options of a request, with its body and the headers of the protocol. */
function requestOf(method: string, body: unknown, mediaType: string | undefined) {
  const headers: Record<string, string> = {
    Accept: MEDIA_TYPE,
    [VERSION_HEADER]: String(PROTOCOL_VERSION),
  }
  const init: RequestInit & { headers: Record<string, string> } = { method, headers }
  if (mediaType !== undefined && body instanceof Blob) {
    headers['Content-Type'] = mediaType
    init.body = body
  } else if (body !== undefined) {
    headers['Content-Type'] = MEDIA_TYPE
    init.body = JSON.stringify(body)
  }
  return init
}

/** The value of JSON text. No text gives null, and text that is not JSON gives undefined. */
function parsed(text: string): unknown {
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The text of the first JSON:API error of a document. */
function errorText(document: unknown, status: number): string {
  const errors = isObject(document) ? document['errors'] : undefined
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined
  if (isObject(first)) {
    const text = first['detail'] ?? first['title']
    if (typeof text === 'string') return text
  }
  return `The server answered ${status}.`
}

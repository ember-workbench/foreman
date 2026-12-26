// The Dovetail bridge (ADR 0010, ADR 0026). The session events go over Dovetail in the room of
// the session (`session:<id>`). A server event is a resource of the type `foreman-event` in the
// store feed of the room. A client sends a `tool.result` as a Dovetail write of the same
// resource type. The bridge checks each event with parseEvent, the trust boundary.
import { createDovetailServer } from '@dovetail-ts/server'
import type {
  DovetailServer,
  DovetailServerOptions,
  WriteContext,
  WriteResult,
} from '@dovetail-ts/server'
import type { JsonApiDocument, JsonObject as DovetailJsonObject } from '@dovetail-ts/protocol'
import { PROTOCOL_VERSION, parseEvent } from '@foreman-ts/protocol'
import type {
  JsonObject,
  JsonValue,
  ServerEvent,
  SessionEvent,
  ToolResultEvent,
} from '@foreman-ts/protocol'
import type { AnyRecord } from '@foreman-ts/registry'
import type { Authenticate, Authorize, Principal } from './auth'
import { Presence } from './presence'

/** The resource type of a session event in the store feed. */
export const EVENT_TYPE = 'foreman-event'

/** The Dovetail room of a session. */
export const sessionRoom = (sessionId: string) => `session:${sessionId}`

/** The session id of a room, or null for a room that is not a session room. */
export function sessionOfRoom(room: string): string | null {
  return room.startsWith('session:') && room.length > 'session:'.length
    ? room.slice('session:'.length)
    : null
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A server event with no envelope: the bridge adds `v`, `session`, `seq` and `at`. */
export type ServerEventBody = DistributiveOmit<ServerEvent, 'v' | 'session' | 'seq' | 'at'>

/** The answer of a client to a `tool.call` event. */
export type ClientToolResult =
  { ok: true; result: JsonValue } | { ok: false; error: { message: string; code?: string } }

export interface BridgeOptions {
  authenticate: Authenticate
  authorize: Authorize
  /** True when the session exists. A client can join only the room of a session. */
  sessionExists(sessionId: string): Promise<boolean>
  /** The time of each event. Default: the system clock. */
  clock?: () => Date
  /**
   * A connection that sends no frame for this time leaves the rooms of its sessions
   * (ADR 0126). Default 60000 ms. The timer uses the `clock` of `dovetail`.
   */
  presenceTimeoutMs?: number
  /** The id of the member that holds the turn of a session, for the `presence` event. */
  holderOf?(sessionId: string): string | null | Promise<string | null>
  /** Options of the Dovetail server, as `limits`, `clock` and `onError`. */
  dovetail?: Omit<DovetailServerOptions<Principal>, 'authenticate' | 'authorize' | 'handleWrite'>
}

interface PendingCall {
  sessionId: string
  resolve(result: ClientToolResult): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The document of an event in the store feed. */
function eventDocument(event: SessionEvent, id: string): JsonApiDocument {
  const attributes: DovetailJsonObject = { event: toJson(event) }
  return { data: { type: EVENT_TYPE, id, attributes } }
}

/** A JSON copy of a value that parseEvent or the resource checks made. */
function toJson(value: object): DovetailJsonObject {
  const copy: DovetailJsonObject = JSON.parse(JSON.stringify(value))
  return copy
}

const reject = (status: number, title: string): WriteResult => ({
  ok: false,
  status,
  errors: [{ status: String(status), title }],
})

export class DovetailBridge {
  readonly dovetail: DovetailServer<Principal>
  readonly #clock: () => Date
  readonly #seq = new Map<string, number>()
  readonly #pending = new Map<string, PendingCall>()
  readonly #listeners = new Set<(event: SessionEvent) => void>()

  constructor(options: BridgeOptions) {
    this.#clock = options.clock ?? (() => new Date())
    this.dovetail = createDovetailServer<Principal>({
      ...options.dovetail,
      authenticate: token => (token === undefined ? null : options.authenticate(token)),
      authorize: async (principal, room, action) => {
        const sessionId = sessionOfRoom(room)
        if (principal === null || sessionId === null) return false
        if (!(await options.sessionExists(sessionId))) return false
        return options.authorize(principal, action === 'join' ? 'join' : 'send', {
          type: 'session',
          id: sessionId,
        })
      },
      handleWrite: write => this.#write(write),
    })
    const presence = new Presence({
      sessionOf: sessionOfRoom,
      changed: (sessionId, members) => {
        void (async () => {
          const holder = (await options.holderOf?.(sessionId)) ?? null
          this.emit(sessionId, { type: 'presence', members, holder })
        })().catch((error: unknown) => options.dovetail?.onError?.(error))
      },
      ...(options.presenceTimeoutMs === undefined ? {} : { timeoutMs: options.presenceTimeoutMs }),
      ...(options.dovetail?.clock === undefined ? {} : { clock: options.dovetail.clock }),
    })
    // Dovetail has no hook for a join or a leave, so each connection goes through the watch.
    const accept = this.dovetail.accept.bind(this.dovetail)
    this.dovetail.accept = transport => accept(presence.watch(transport))
  }

  /** Calls `listener` with each event that the bridge sends or gets. */
  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Sends a server event to the room of a session. It gives the full event. */
  emit(sessionId: string, body: ServerEventBody): ServerEvent {
    const seq = this.#seq.get(sessionId) ?? 0
    const parsed = parseEvent(
      { ...body, v: PROTOCOL_VERSION, session: sessionId, seq, at: this.#clock().toISOString() },
      { from: 'server' },
    )
    if (!parsed.ok)
      throw new Error(
        `bridge: the server made an event that is not valid: ${parsed.error.path} ${parsed.error.message}`,
      )
    this.#seq.set(sessionId, seq + 1)
    const event = parsed.event
    if (event.type === 'tool.result') throw new Error('bridge: tool.result is a client event')
    this.dovetail.publish(sessionRoom(sessionId), eventDocument(event, `${sessionId}:${seq}`))
    for (const listener of this.#listeners) listener(event)
    return event
  }

  /** Sends a changed resource of a session to the store feed of its room (ADR 0010). */
  publishRecord(sessionId: string, record: AnyRecord): void {
    const relationships: Record<string, unknown> = { ...record.relationships }
    this.dovetail.publish(sessionRoom(sessionId), {
      data: {
        type: record.type,
        id: record.id,
        attributes: toJson(record.attributes),
        relationships: relationshipsOf(relationships),
      },
    })
  }

  /** Sends the delete of a resource of a session to its room. */
  removeRecord(sessionId: string, ref: { type: string; id: string }): void {
    this.dovetail.remove(sessionRoom(sessionId), ref)
  }

  /**
   * Asks the clients of a session to run a tool (a `tool.call` event), and waits for the first
   * `tool.result`. The wait ends with an error after `timeoutMs` or on `signal`.
   */
  requestClientTool(
    sessionId: string,
    call: { toolCall: string; turn: string; name: string; arguments: JsonObject },
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<ClientToolResult> {
    return new Promise(resolve => {
      const done = (result: ClientToolResult) => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
        this.#pending.delete(call.toolCall)
        resolve(result)
      }
      const timer = setTimeout(
        () =>
          done({
            ok: false,
            error: { message: 'No client ran the tool in time.', code: 'timeout' },
          }),
        options.timeoutMs,
      )
      const abort = () =>
        done({ ok: false, error: { message: 'The turn stopped.', code: 'cancelled' } })
      if (options.signal?.aborted) return abort()
      options.signal?.addEventListener('abort', abort, { once: true })
      this.#pending.set(call.toolCall, { sessionId, resolve: done })
      this.emit(sessionId, { type: 'tool.call', ...call })
    })
  }

  /** The number of client tool calls that wait for a result. */
  get pendingToolCalls(): number {
    return this.#pending.size
  }

  close(): void {
    this.dovetail.close()
  }

  async #write(write: WriteContext<Principal>): Promise<WriteResult> {
    const sessionId = sessionOfRoom(write.room)
    const parsed = toolResultOf(write.op, sessionId)
    if ('refusal' in parsed) return parsed.refusal
    const { event } = parsed
    const pending = this.#pending.get(event.toolCall)
    if (pending === undefined || pending.sessionId !== sessionId)
      return reject(409, 'No tool call of this session waits for this result.')
    for (const listener of this.#listeners) listener(event)
    pending.resolve(resultOf(event))
    return { ok: true, document: eventDocument(event, `${sessionId}:result:${event.toolCall}`) }
  }
}

/** The attributes of an event resource, or null for other data. */
function eventAttributes(data: unknown): Record<string, unknown> | null {
  if (!isRecord(data) || data['type'] !== EVENT_TYPE) return null
  return isRecord(data['attributes']) ? data['attributes'] : null
}

/** The `tool.result` event of a write to a session room, or the refusal of the write. */
function toolResultOf(
  op: WriteContext<Principal>['op'],
  sessionId: string | null,
): { event: ToolResultEvent } | { refusal: WriteResult } {
  if (sessionId === null || op.op !== 'upsert')
    return { refusal: reject(422, 'A session room takes only events.') }
  const attributes = eventAttributes(op.document.data)
  if (attributes === null)
    return { refusal: reject(422, `A write must be one ${EVENT_TYPE} resource.`) }
  const parsed = parseEvent(attributes['event'], { from: 'client' })
  if (!parsed.ok)
    return {
      refusal: reject(422, `The event is not valid: ${parsed.error.path} ${parsed.error.message}`),
    }
  const event = parsed.event
  if (event.type !== 'tool.result' || event.session !== sessionId)
    return { refusal: reject(422, 'The event must be a tool.result of the session of the room.') }
  return { event }
}

function resultOf(event: ToolResultEvent): ClientToolResult {
  return event.ok ? { ok: true, result: event.result } : { ok: false, error: event.error }
}

/** The relationships of a resource, in the Dovetail form: only the `data` of each one. */
function relationshipsOf(value: Record<string, unknown>) {
  const out: Record<
    string,
    { data: { type: string; id: string } | { type: string; id: string }[] | null }
  > = {}
  for (const [name, relationship] of Object.entries(value)) {
    if (!isRecord(relationship)) continue
    const data = relationship['data']
    const ref = (item: unknown) =>
      isRecord(item) && typeof item['type'] === 'string' && typeof item['id'] === 'string'
        ? [{ type: item['type'], id: item['id'] }]
        : []
    out[name] = {
      data: Array.isArray(data) ? data.flatMap(ref) : data === null ? null : (ref(data)[0] ?? null),
    }
  }
  return out
}

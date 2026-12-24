// createForemanServer: the Node server of Foreman. It joins the registry, the session runtime,
// the Dovetail bridge, the rate limits and the HTTP API in one Hono app. `listen` serves it on
// Node with @hono/node-server.
import { serve } from '@hono/node-server'
import type { WebSocketServerLike } from '@hono/node-server'
import { dovetailRoutes } from '@dovetail-ts/server'
import type { DovetailServer } from '@dovetail-ts/server'
import { Hono } from 'hono'
import { WebSocketServer } from 'ws'
import type { Tracer } from '@opentelemetry/api'
import type { PriceTable } from '@foreman-ts/core'
import { Registry } from '@foreman-ts/registry'
import type { RecordStore, Resources } from '@foreman-ts/registry'
import type { Authenticate, Authorize, Principal } from './auth'
import { DovetailBridge } from './bridge'
import type { BridgeOptions } from './bridge'
import { foremanRoutes, notFound } from './http'
import { pick } from './pick'
import { RateLimiter } from './rate-limit'
import type { RateLimiterOptions } from './rate-limit'
import { SessionRuntime } from './runtime'
import type { RunTurn, ServerTool } from './runtime'
import type { AgentFactory } from './core'
import type { WebhookSettings } from './webhook'
import { dispatchHooks } from './hooks'
import { CostTracker } from './costs'
import { defaultTracer } from './telemetry'
import type { Vault } from './vault'
import { DEFAULT_MAX_ATTACHMENT_BYTES, MemoryAttachmentStore } from './attachments'
import type { AttachmentStore } from './attachments'
import type { SnapshotStore } from './snapshots'
import type { MemoryStore } from '@foreman-ts/memory'

/** The path of the Dovetail routes in the app. */
export const DOVETAIL_PATH = '/foreman/dovetail'

export interface ForemanServerOptions {
  /** Gives the principal of a bearer token, or null to refuse it. */
  authenticate: Authenticate
  /** Decides each request and each Dovetail join and write. Default: allow each one. */
  authorize?: Authorize
  /** Where the resources stay. Default: memory. */
  store?: RecordStore
  /** The rate limiter, or its options. */
  rateLimits?: RateLimiter | RateLimiterOptions
  /**
   * Gives the core Agent of an agent resource (ADR 0027), as `loopAgents(...)`. It comes before
   * `runTurn`.
   */
  agents?: AgentFactory
  /** Runs an agent turn with no core Agent (ADR 0027). Without it and `agents`, each agent turn fails. */
  runTurn?: RunTurn
  /** The tools that run in the server process, by name. */
  tools?: Record<string, ServerTool>
  /** The secrets vault. Webhook tools need it for the signature secret. */
  vault?: Vault
  webhooks?: WebhookSettings
  /** The wait for the result of a client tool. Default 60000 ms. */
  clientToolTimeoutMs?: number
  /** The time of the resources and the events. Default: the system clock. */
  clock?: () => Date
  /** Makes the id of a new resource. Default: a random UUID. */
  ids?: () => string
  /** A connection with no frame for this time leaves its sessions (ADR 0126). Default 60 s. */
  presenceTimeoutMs?: number
  /** Options of the Dovetail server: `limits`, `clock`, `notifications`, `docs`. */
  dovetail?: BridgeOptions['dovetail']
  /**
   * The OpenTelemetry tracer of the GenAI and HTTP spans (ADR 0065). Default: the tracer of the
   * global API, which is a no-op until the host registers an SDK.
   */
  tracer?: Tracer
  /** The cost totals of the sessions, users and agents (ADR 0066). Default: a new tracker. */
  costs?: CostTracker
  /**
   * The price table for the `runTurn` seam, when a run gives usage with no cost. Default:
   * `MODEL_PRICES` of `@foreman-ts/core`. A `LoopAgent` takes its own `price`.
   */
  prices?: PriceTable
  /** Where the snapshots of the machines stay, for a restart (ADR 0124). Default: memory. */
  snapshots?: SnapshotStore
  /**
   * The memory store of the agents (ADR 0125). With it, each core Agent recalls and writes
   * memories in the scope of its session and user, unless the agent has `config.memory: false`.
   */
  memory?: MemoryStore
  /** Where the bytes of the attachments stay. Default: memory. */
  attachments?: AttachmentStore
  /** The largest attachment, in bytes. Default 10 MiB. */
  maxAttachmentBytes?: number
  /** Gets each error that the server does not send to a client. */
  onError?(error: unknown): void
}

export interface ForemanServer {
  /** The Hono app: the HTTP API, and the Dovetail routes under `/foreman/dovetail`. */
  app: Hono
  /** Answers one request. */
  fetch(request: Request): Promise<Response>
  registry: Registry
  resources: Resources
  runtime: SessionRuntime
  bridge: DovetailBridge
  dovetail: DovetailServer<Principal>
  /** The token and cost totals of the agent turns (ADR 0066). */
  costs: CostTracker
  /** Closes each Dovetail connection, and the agents that the sessions keep (ADR 0195). */
  close(): void
}

const allowAll: Authorize = () => true

const BRIDGE_KEYS = ['presenceTimeoutMs', 'clock', 'dovetail'] as const
const RUNTIME_KEYS = [
  'prices',
  'agents',
  'runTurn',
  'tools',
  'vault',
  'webhooks',
  'clientToolTimeoutMs',
  'onError',
  'snapshots',
  'memory',
] as const
const HOOK_KEYS = ['webhooks', 'vault', 'onError'] as const

function makeRegistry(options: ForemanServerOptions): Registry {
  return new Registry(pick(options, ['store', 'clock', 'ids'] as const))
}

function makeBridge(
  options: ForemanServerOptions,
  resources: Resources,
  holderOf: (id: string) => Promise<string | null>,
): DovetailBridge {
  return new DovetailBridge({
    authenticate: options.authenticate,
    authorize: options.authorize ?? allowAll,
    sessionExists: async id => (await resources.get('session', id)) !== null,
    holderOf,
    ...pick(options, BRIDGE_KEYS),
  })
}

function makeLimiter(options: ForemanServerOptions): RateLimiter {
  return options.rateLimits instanceof RateLimiter
    ? options.rateLimits
    : new RateLimiter(options.rateLimits ?? {})
}

/** The Hono app: the Dovetail routes, and the HTTP API. */
function makeApp(
  options: ForemanServerOptions,
  parts: {
    bridge: DovetailBridge
    resources: Resources
    runtime: SessionRuntime
    tracer: Tracer
  },
): Hono {
  const { bridge, resources, runtime, tracer } = parts
  const app = new Hono()
  app.route(DOVETAIL_PATH, dovetailRoutes(bridge.dovetail))
  app.route(
    '/',
    foremanRoutes({
      resources,
      runtime,
      authenticate: options.authenticate,
      authorize: options.authorize ?? allowAll,
      limiter: makeLimiter(options),
      tracer,
      attachments: options.attachments ?? new MemoryAttachmentStore(),
      maxAttachmentBytes: options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      ...pick(options, ['onError'] as const),
    }),
  )
  app.notFound(notFound)
  return app
}

export function createForemanServer(options: ForemanServerOptions): ForemanServer {
  const registry = makeRegistry(options)
  const resources = registry.resources
  const bridge = makeBridge(
    options,
    resources,
    async (id: string): Promise<string | null> => (await runtime.machineOf(id)).holder,
  )
  const tracer = options.tracer ?? defaultTracer()
  const costs = options.costs ?? new CostTracker()
  const runtime: SessionRuntime = new SessionRuntime({
    registry,
    bridge,
    tracer,
    costs,
    ...pick(options, RUNTIME_KEYS),
  })
  bridge.onEvent(event => {
    void dispatchHooks({ registry, ...pick(options, HOOK_KEYS) }, event)
  })

  const app = makeApp(options, { bridge, resources, runtime, tracer })
  return {
    app,
    fetch: async request => app.fetch(request),
    registry,
    resources,
    runtime,
    bridge,
    dovetail: bridge.dovetail,
    costs,
    close: () => {
      bridge.close()
      void runtime.closeAgents()
    },
  }
}

export interface ListenOptions {
  /** Default 4000. Give 0 for a free port. */
  port?: number
  hostname?: string
  /**
   * A WebSocket server for the Dovetail `ws` route, as `new WebSocketServer({ noServer: true })`
   * of the `ws` package. Default: `listen` makes one, and closes it at `close()`.
   */
  websocket?: WebSocketServerLike
}

export interface Listening {
  port: number
  /** The base URL, as `http://localhost:4000`. */
  url: string
  close(): Promise<void>
}

/** Serves a Foreman server on Node. */
export function listen(server: ForemanServer, options: ListenOptions = {}): Promise<Listening> {
  const own = options.websocket === undefined ? new WebSocketServer({ noServer: true }) : null
  const websocket = options.websocket ?? own
  return new Promise((resolve, reject) => {
    // The port can be in use. Later errors of the server go to Node, as before.
    const refuse = (error: Error) => {
      own?.close()
      reject(error)
    }
    const http = serve(
      {
        fetch: server.app.fetch,
        port: options.port ?? 4000,
        ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
        ...(websocket === null ? {} : { websocket: { server: websocket } }),
      },
      info => {
        http.off('error', refuse)
        resolve({
          port: info.port,
          url: `http://${options.hostname ?? 'localhost'}:${info.port}`,
          close: () =>
            new Promise(done => {
              server.close()
              own?.close()
              http.close(() => done())
              if ('closeAllConnections' in http) http.closeAllConnections()
            }),
        })
      },
    )
    http.once('error', refuse)
  })
}

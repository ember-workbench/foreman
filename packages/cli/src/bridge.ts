// `foreman bridge`: the tool bridge of a developer machine (decision 19, ADR 0026). A tool with
// `execution: 'bridge'` runs on the machine of the developer. The server sends each call as a
// `tool.call` event in the room of the session. The bridge connects out to the server over
// Dovetail, joins the rooms of the sessions, runs each call of a tool of its module, and sends
// the result as a `tool.result` write. The first result wins on the server.
import { pathToFileURL } from 'node:url'
import type { Command } from 'commander'
import type { JsonObject, JsonValue, SessionEvent, ToolCallEvent } from '@foreman-ts/protocol'
import type { ForemanApi } from './api'
import { isObject } from './api'
import { applyConfig } from './apply'
import { DovetailLink } from './dovetail'
import { messageOf, toJson } from './entries'
import type { Entry } from './entries'
import { CliError } from './io'
import type { Context, ServerSettings } from './io'

/** What a bridge tool gets with its arguments. */
export interface BridgeToolContext {
  session: string
  turn: string
  toolCall: string
  /** Aborts when the bridge stops. */
  signal: AbortSignal
}

/** The handler of a bridge tool. It gives a JSON value, or throws to fail the call. */
export type BridgeHandler = (args: JsonObject, context: BridgeToolContext) => unknown

/** A bridge tool with the fields that `--register` writes to the registry. */
export interface BridgeTool {
  description?: string
  inputSchema?: JsonObject
  approval?: 'auto' | 'ask' | 'deny'
  run: BridgeHandler
}

/** The default export of a bridge module, or the value of a function that it exports. */
export interface BridgeModule {
  tools: Record<string, BridgeHandler | BridgeTool>
}

interface LoadedTool {
  name: string
  run: BridgeHandler
  entry: Entry
}

function handlerOf(value: unknown): value is BridgeHandler {
  return typeof value === 'function'
}

/** The tool of one entry of `tools`: a function, or an object with a `run` function. */
function loadTool(name: string, tool: unknown, path: string): LoadedTool {
  const entry: Entry = { name, execution: 'bridge' }
  if (handlerOf(tool)) return { name, run: tool, entry }
  if (!isObject(tool) || !handlerOf(tool['run']))
    throw new CliError(
      `The tools.${name} of the module ${path} must be a function, or an object with a run function.`,
    )
  for (const key of ['description', 'inputSchema', 'approval'])
    if (tool[key] !== undefined) entry[key] = toJson(tool[key], `tools.${name}.${key}`)
  return { name, run: tool['run'], entry }
}

/** The tools of a bridge module. */
export function bridgeTools(value: unknown, path: string): LoadedTool[] {
  if (!isObject(value) || !isObject(value['tools']))
    throw new CliError(`The module ${path} must export an object with tools.`)
  const tools = Object.entries(value['tools']).map(([name, tool]) => loadTool(name, tool, path))
  if (tools.length === 0) throw new CliError(`The module ${path} has no tools.`)
  return tools
}

export interface BridgeOptions extends ServerSettings {
  module: string
  session?: string[]
  poll: string
  register?: boolean
}

type ToolResultBody =
  | { toolCall: string; ok: true; result: JsonValue }
  | { toolCall: string; ok: false; error: { message: string } }

/** One running bridge. */
class Bridge {
  readonly #context: Context
  readonly #api: ForemanApi
  readonly #link: DovetailLink
  readonly #tools: Map<string, LoadedTool>
  readonly #seen = new Set<string>()
  readonly #joined = new Set<string>()
  /** The sessions that refused a join. The next look for sessions tries them again. */
  readonly #refused = new Set<string>()
  readonly #running = new Set<Promise<void>>()
  readonly #abort = new AbortController()

  constructor(
    services: { context: Context; api: ForemanApi; link: DovetailLink },
    tools: LoadedTool[],
  ) {
    const { context, api, link } = services
    this.#context = context
    this.#api = api
    this.#link = link
    this.#tools = new Map(tools.map(tool => [tool.name, tool]))
    link.onEvent(event => this.#event(event))
  }

  get link(): DovetailLink {
    return this.#link
  }

  get toolCount(): number {
    return this.#tools.size
  }

  get sessions(): number {
    return this.#joined.size
  }

  /** Joins the room of a session and replays its feed, so no call is lost. */
  async join(session: string): Promise<void> {
    if (this.#joined.has(session)) return
    this.#joined.add(session)
    try {
      await this.#link.join(`session:${session}`, 'c0')
    } catch (error) {
      this.#joined.delete(session)
      if (this.#refused.has(session)) return
      this.#refused.add(session)
      this.#context.err(
        `foreman: The bridge cannot join the session ${session}: ${messageOf(error)}\n`,
      )
    }
  }

  /** Joins each session of the server that the bridge did not join yet. */
  async joinAll(): Promise<void> {
    for (const session of await this.#api.list('session')) await this.join(session.id)
  }

  #event(event: SessionEvent): void {
    if (event.type === 'tool.result') {
      this.#seen.add(event.toolCall)
      return
    }
    if (event.type !== 'tool.call') return
    const tool = this.#tools.get(event.name)
    if (tool === undefined || this.#seen.has(event.toolCall)) return
    this.#seen.add(event.toolCall)
    const running = this.#run(tool, event).finally(() => this.#running.delete(running))
    this.#running.add(running)
  }

  /** True when the call waits for a result from a bridge tool. */
  async #waits(tool: LoadedTool, event: ToolCallEvent): Promise<boolean> {
    // A replay of the room can hold calls that have a result. Run only a call that waits.
    const call = await this.#api.get('tool-call', event.toolCall)
    if (call !== null && call.attributes['state'] !== 'running') return false
    const registered = await this.#api.find('tool', tool.name)
    return registered?.attributes['execution'] === 'bridge'
  }

  /** Runs the tool, and gives the body of the result that goes to the server. */
  async #execute(tool: LoadedTool, event: ToolCallEvent): Promise<ToolResultBody> {
    try {
      const value = await tool.run(event.arguments, {
        session: event.session,
        turn: event.turn,
        toolCall: event.toolCall,
        signal: this.#abort.signal,
      })
      return { toolCall: event.toolCall, ok: true, result: toJson(value ?? null, 'result') }
    } catch (error) {
      return { toolCall: event.toolCall, ok: false, error: { message: messageOf(error) } }
    }
  }

  async #run(tool: LoadedTool, event: ToolCallEvent): Promise<void> {
    try {
      if (!(await this.#waits(tool, event))) return
      const body = await this.#execute(tool, event)
      await this.#link.sendToolResult(event.session, body)
      this.#context.out(
        `Ran ${tool.name} for the call ${event.toolCall}: ${body.ok ? 'ok' : `failed: ${body.error.message}`}\n`,
      )
    } catch (error) {
      this.#context.err(
        `foreman: The call ${event.toolCall} of ${tool.name} failed: ${messageOf(error)}\n`,
      )
    }
  }

  /** Stops the bridge: aborts the tools that run, and waits for them. */
  async stop(): Promise<void> {
    this.#abort.abort()
    await Promise.allSettled([...this.#running])
  }
}

/** Warns about each tool of the module that the server does not send to the bridge. */
async function checkRegistry(context: Context, api: ForemanApi, tools: LoadedTool[]) {
  const registered = await api.list('tool')
  for (const tool of tools) {
    const record = registered.find(item => item.attributes['name'] === tool.name)
    if (record === undefined)
      context.err(
        `foreman: The registry has no tool ${tool.name}. Add it with --register or "foreman tool add ${tool.name} --execution bridge".\n`,
      )
    else if (record.attributes['execution'] !== 'bridge')
      context.err(
        `foreman: The tool ${tool.name} has the execution ${String(record.attributes['execution'])}. The bridge runs only the calls of bridge tools.\n`,
      )
  }
}

/** The poll time of the `--poll` option, in milliseconds. Throws when it is not a time. */
function pollTimeOf(text: string): number {
  const poll = Number(text)
  if (!Number.isFinite(poll) || poll < 1)
    throw new CliError(`The poll time must be a positive number: ${text}`)
  return poll
}

/** The value that the module at `path` exports: its default export, or what the default gives. */
async function loadModuleValue(context: Context, path: string): Promise<unknown> {
  let loaded: unknown
  try {
    loaded = await context.importModule(pathToFileURL(path).href)
  } catch (error) {
    throw new CliError(`The CLI cannot load ${path}: ${messageOf(error)}`)
  }
  const value = isObject(loaded) && 'default' in loaded ? loaded['default'] : loaded
  return typeof value === 'function' ? await value() : value
}

/**
 * Joins the sessions that `--session` names. With none named, joins each session and looks for
 * new ones every `poll` ms. Gives the timer of that look, when there is one.
 */
async function joinSessions(
  context: Context,
  bridge: Bridge,
  when: { sessions: string[] | undefined; poll: number },
): Promise<ReturnType<typeof setInterval> | undefined> {
  const { sessions, poll } = when
  if (sessions !== undefined) {
    for (const session of sessions) await bridge.join(session)
    return undefined
  }
  await bridge.joinAll()
  let polling = false
  return setInterval(() => {
    if (polling) return
    polling = true
    bridge
      .joinAll()
      .catch((error: unknown) =>
        context.err(`foreman: The bridge cannot list the sessions: ${messageOf(error)}\n`),
      )
      .finally(() => {
        polling = false
      })
  }, poll)
}

/** Joins the sessions, and runs the bridge until Ctrl+C or until the link closes. */
async function serve(
  context: Context,
  bridge: Bridge,
  when: { sessions: string[] | undefined; poll: number },
): Promise<void> {
  const link = bridge.link
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    timer = await joinSessions(context, bridge, when)
    context.out(
      `The bridge is ready: ${bridge.toolCount} tools, ${bridge.sessions} sessions. Press Ctrl+C to stop.\n`,
    )
    const closed = new Promise<void>(resolve => link.onClose(resolve))
    await Promise.race([context.stopped(), closed])
    if (link.isClosed) throw new CliError('The connection to the server closed.')
  } finally {
    if (timer !== undefined) clearInterval(timer)
    await bridge.stop()
    link.close()
  }
}

/** Adds `bridge` to the program. */
export function bridgeCommand(context: Context, program: Command): void {
  program
    .command('bridge')
    .description(
      'Run the tools of a module on this machine for the server. The server sends each call of a bridge tool, and the bridge sends the result.',
    )
    .requiredOption(
      '--module <path>',
      'The module of the tools. Its default export is { tools: { <name>: handler or { description, inputSchema, approval, run } } }.',
    )
    .option(
      '--session <id>',
      'Join only this session. Use it again for more. Default: each session, and new sessions as they come.',
      (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
    )
    .option('--poll <ms>', 'How often to look for new sessions, in milliseconds.', '2000')
    .option('--register', 'Add or update each tool of the module in the registry as a bridge tool.')
    .action(async (_options: unknown, cmd: Command) => {
      const options: BridgeOptions = cmd.optsWithGlobals()
      const poll = pollTimeOf(options.poll)
      const path = context.path(options.module)
      const tools = bridgeTools(await loadModuleValue(context, path), path)
      const api = context.api(options)
      if (options.register === true)
        await applyConfig(api, { tools: tools.map(tool => tool.entry) }, context.cwd, change =>
          context.out(`${change.action} tool ${change.name}\n`),
        )
      await checkRegistry(context, api, tools)
      const { baseUrl, token } = context.settings(options)
      const link = await DovetailLink.connect({
        baseUrl,
        fetch: context.fetch,
        ...(token === undefined ? {} : { token }),
      })
      const bridge = new Bridge({ context, api, link }, tools)
      await serve(context, bridge, { sessions: options.session, poll })
    })
}

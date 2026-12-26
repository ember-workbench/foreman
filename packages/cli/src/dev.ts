// `foreman dev`: a local Foreman dev server from @foreman-ts/server. It keeps the resources in
// memory, accepts one token, and runs until SIGINT or SIGTERM. With no module, an echo agent
// runs each agent turn, so a person can try the CLI and the chat with no model and no key.
import type { Command } from 'commander'
import { Vault, createForemanServer, listen } from '@foreman-ts/server'
import type {
  AgentFactory,
  Authorize,
  ForemanServerOptions,
  RunTurn,
  ServerTool,
} from '@foreman-ts/server'
import { ForemanApi, isObject } from './api'
import { applyConfig, loadConfig } from './apply'
import { dirname } from 'node:path'
import { CliError } from './io'
import type { Context, ServerSettings } from './io'

/** The options that a `--module` can give to the dev server. */
export type DevModuleOptions = Pick<
  ForemanServerOptions,
  'agents' | 'runTurn' | 'tools' | 'authorize' | 'vault' | 'webhooks' | 'clientToolTimeoutMs'
>

/** The echo agent: it answers with the text of the last user message. */
export const echoTurn: RunTurn = async run => {
  const last = [...run.history].reverse().find(message => message.attributes.role === 'user')
  const text = (last?.attributes.parts ?? [])
    .flatMap(part => (part.type === 'text' ? [part.text] : []))
    .join('\n')
  await run.text(`Echo: ${text}`)
}

/**
 * True when the value is a function. A module is JavaScript: the CLI can check that a value is a
 * function, but not its signature. The type of `T` is the contract of the module (ADR 0057).
 */
function functionOf<T extends (...args: never[]) => unknown>(value: unknown): value is T {
  return typeof value === 'function'
}

type Fail = (key: string, what: string) => CliError

/** The value, when it is a function. Throws the error of `fail` when it is not. */
function checkedFunction<T extends (...args: never[]) => unknown>(
  value: unknown,
  key: string,
  fail: Fail,
): T {
  if (!functionOf<T>(value)) throw fail(key, 'a function')
  return value
}

/** The handlers of the `tools` option: an object of functions. */
function toolsOf(tools: unknown, fail: Fail): Record<string, ServerTool> {
  if (!isObject(tools)) throw fail('tools', 'an object of functions')
  const handlers: Record<string, ServerTool> = {}
  for (const [name, handler] of Object.entries(tools)) {
    handlers[name] = checkedFunction<ServerTool>(handler, `tools.${name}`, fail)
  }
  return handlers
}

function vaultOf(vault: unknown, fail: Fail): Vault {
  if (!(vault instanceof Vault)) throw fail('vault', 'a Vault of @foreman-ts/server')
  return vault
}

/** The `webhooks` option: an object with `allow` and `secretRef`, and the optional keys. */
function webhooksOf(webhooks: unknown, fail: Fail): NonNullable<DevModuleOptions['webhooks']> {
  if (
    !isObject(webhooks) ||
    !Array.isArray(webhooks['allow']) ||
    typeof webhooks['secretRef'] !== 'string'
  )
    throw fail('webhooks', 'an object with allow and secretRef')
  const allow = webhooks['allow'].filter((host): host is string => typeof host === 'string')
  const timeoutMs = webhooks['timeoutMs']
  return {
    allow,
    secretRef: webhooks['secretRef'],
    allowHttp: webhooks['allowHttp'] === true,
    allowPrivate: webhooks['allowPrivate'] === true,
    ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
  }
}

/** The options that are functions: the agents, the turn runner and the authorizer. */
function addFunctionOptions(
  options: DevModuleOptions,
  values: Record<string, unknown>,
  fail: Fail,
): void {
  const { agents, runTurn, authorize } = values
  if (agents !== undefined) options.agents = checkedFunction<AgentFactory>(agents, 'agents', fail)
  if (runTurn !== undefined) options.runTurn = checkedFunction<RunTurn>(runTurn, 'runTurn', fail)
  if (authorize !== undefined)
    options.authorize = checkedFunction<Authorize>(authorize, 'authorize', fail)
}

/** The options that are data: the tools, the vault, the webhooks and the client tool time limit. */
function addDataOptions(
  options: DevModuleOptions,
  values: Record<string, unknown>,
  fail: Fail,
): void {
  const { tools, vault, webhooks, clientToolTimeoutMs } = values
  if (tools !== undefined) options.tools = toolsOf(tools, fail)
  if (vault !== undefined) options.vault = vaultOf(vault, fail)
  if (webhooks !== undefined) options.webhooks = webhooksOf(webhooks, fail)
  if (clientToolTimeoutMs !== undefined) {
    if (typeof clientToolTimeoutMs !== 'number') throw fail('clientToolTimeoutMs', 'a number')
    options.clientToolTimeoutMs = clientToolTimeoutMs
  }
}

/**
 * The server options of a module. The default export is an object, or a function that gives
 * one. The CLI checks the shape of each known key.
 */
export function devModuleOptions(value: unknown, path: string): DevModuleOptions {
  if (!isObject(value)) throw new CliError(`The module ${path} must export an object of options.`)
  const options: DevModuleOptions = {}
  const fail: Fail = (key, what) =>
    new CliError(`The ${key} of the module ${path} must be ${what}.`)
  const { agents, runTurn, tools, authorize, vault, webhooks, clientToolTimeoutMs } = value
  addFunctionOptions(options, { agents, runTurn, authorize }, fail)
  addDataOptions(options, { tools, vault, webhooks, clientToolTimeoutMs }, fail)
  return options
}

export interface DevOptions extends ServerSettings {
  port: string
  host?: string
  user: string
  file?: string
  module?: string
}

/** The port number of the `--port` option. Throws when it is not a port. */
function portOf(text: string): number {
  const port = Number(text)
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new CliError(`The port must be a whole number from 0 to 65535: ${text}`)
  return port
}

/** The options of the `--module` file, or none when the option is not there. */
async function moduleOptionsOf(
  context: Context,
  file: string | undefined,
): Promise<DevModuleOptions> {
  if (file === undefined) return {}
  const path = context.path(file)
  return devModuleOptions(await context.loadModule(path), path)
}

/** The server of one user with one token. The echo agent runs the turns when no module does. */
function devServer(user: string, token: string, extra: DevModuleOptions) {
  return createForemanServer({
    authenticate: candidate => (candidate === token ? { id: user } : null),
    ...(extra.agents === undefined && extra.runTurn === undefined ? { runTurn: echoTurn } : {}),
    ...extra,
  })
}

/** The address, the token and the server that `--file` applies a config to. */
interface AppliedTarget {
  url: string
  token: string
  server: ReturnType<typeof createForemanServer>
}

/** Applies the `--file` config to the server that just started. */
async function applyAtStart(context: Context, file: string, target: AppliedTarget): Promise<void> {
  const path = context.path(file)
  const config = await loadConfig(context, path)
  const api = new ForemanApi({
    baseUrl: target.url,
    token: target.token,
    fetch: (input, init) => target.server.fetch(new Request(input, init)),
  })
  const changes = await applyConfig(api, config, dirname(path))
  const created = changes.filter(change => change.action === 'created').length
  context.out(`Applied ${file}: ${created} created.\n`)
}

/** Tells the address of the server, applies the `--file` config and waits for Ctrl+C. */
async function runUntilStopped(
  context: Context,
  file: string | undefined,
  target: AppliedTarget,
): Promise<void> {
  context.out(
    `Foreman dev server at ${target.url}. Token: ${target.token}. Press Ctrl+C to stop.\n`,
  )
  if (file !== undefined) await applyAtStart(context, file, target)
  await context.stopped()
}

/** Adds `dev` to the program. */
export function devCommand(context: Context, program: Command): void {
  program
    .command('dev')
    .description(
      'Run a local Foreman dev server. It keeps the resources in memory and stops on Ctrl+C.',
    )
    .option('-p, --port <port>', 'The port. 0 takes a free port.', '4000')
    .option('--host <name>', 'The host name to listen on. Default: localhost.')
    .option('--user <id>', 'The id of the user of the token.', 'dev')
    .option('-f, --file <path>', 'Apply this config file at the start.')
    .option(
      '--module <path>',
      'A module whose default export gives more server options: agents, runTurn, tools, authorize, vault, webhooks.',
    )
    .action(async (_options: unknown, cmd: Command) => {
      const options: DevOptions = cmd.optsWithGlobals()
      const port = portOf(options.port)
      const token = options.token ?? context.env['FOREMAN_TOKEN'] ?? 'dev'
      const extra = await moduleOptionsOf(context, options.module)
      const server = devServer(options.user, token, extra)
      const serve = context.io.listen ?? listen
      // With no host, Node listens on each network interface, and the default token is `dev`.
      const listening = await serve(server, { port, hostname: options.host ?? 'localhost' })
      try {
        await runUntilStopped(context, options.file, { url: listening.url, token, server })
      } finally {
        await listening.close()
      }
      context.out('The dev server stopped.\n')
    })
}

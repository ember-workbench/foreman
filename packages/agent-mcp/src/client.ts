// The MCP client (ADR 0028): tools, prompts and resources of an MCP server, over Streamable
// HTTP, and over stdio from `@foreman-ts/agent-mcp/node` (ADR 0192). It wraps the Client of
// @modelcontextprotocol/sdk and gives plain values, so the server and the core can use MCP
// tools as Foreman tools. This file must not load the stdio transport, so it runs in a browser.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ElicitRequest, ElicitResult } from '@modelcontextprotocol/sdk/types.js'
import type { JsonObject, JsonValue, McpServerAttributes, ProviderTool } from '@foreman-ts/protocol'

export class McpError extends Error {
  override readonly name = 'McpError'
}

/**
 * The error of a call on a connection that is closed. Only this package uses it. A tool can give
 * the same text as a closed connection, so the text does not tell.
 */
export class ClosedError extends McpError {}

/** A tool of an MCP server. */
export interface McpTool {
  name: string
  description: string
  /** The JSON Schema of the arguments. */
  inputSchema: JsonObject
}

/** A content block of a tool result: text, or another kind as JSON. */
export type McpContent = { type: 'text'; text: string } | ({ type: string } & JsonObject)

/** The result of a tool call. `ok` is false when the server marks the result as an error. */
export interface McpToolResult {
  ok: boolean
  /** The text blocks of the result, joined with new lines. */
  text: string
  /** The structured content, when the tool gives one. */
  structured?: JsonObject
  content: McpContent[]
}

export interface McpPrompt {
  name: string
  description?: string
  arguments?: { name: string; description?: string; required?: boolean }[]
}

/** A prompt of an MCP server, with its text messages. */
export interface McpPromptResult {
  description?: string
  messages: { role: 'user' | 'assistant'; text: string }[]
}

export interface McpResource {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

/** One part of a resource: text, or a blob as base64. */
export interface McpResourceContent {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
}

/** A tool handler: the arguments in, the result out. A failed call throws McpError. */
export type McpToolHandler = (args: JsonObject) => Promise<JsonValue>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A JSON copy of a value. Values that JSON cannot hold become null. */
function toJson(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(toJson)
  if (isRecord(value)) return toJsonObject(value)
  return null
}

function toJsonObject(value: Record<string, unknown>): JsonObject {
  const out: JsonObject = {}
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = toJson(item)
  return out
}

/** `{ [key]: value }`, or `{}` when the value is undefined. */
function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  const out: Partial<Record<K, V>> = {}
  if (value !== undefined) out[key] = value
  return out
}

/**
 * The name of an MCP tool in Foreman: `<server>__<tool>`, with only letters, digits, `_` and
 * `-`, and 64 characters at most (the tool name pattern of the registry).
 */
export function mcpToolName(server: string, tool: string): string {
  const clean = (text: string) => text.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `${clean(server)}__${clean(tool)}`.slice(0, 64)
}

export interface McpClientInfo {
  name: string
  version: string
}

/**
 * The longest time that a timer can have (about 24 days). The SDK ends each request after one
 * minute, and a turn or an approval can take longer. The signal stops such a request.
 */
export const NO_TIMEOUT = 2 ** 31 - 1

const DEFAULT_INFO: McpClientInfo = { name: 'foreman', version: '0.0.0' }

/** The params of an elicitation request of a server: a form, or a URL to open. */
export type McpElicitation = ElicitRequest['params']

/** Answers an elicitation of the server. */
export type McpElicitHandler = (
  request: McpElicitation,
  signal: AbortSignal,
) => Promise<ElicitResult>

export interface McpClientOptions {
  /**
   * Answers the elicitations of the server. With it, the client tells the server that it can
   * elicit (form and URL modes).
   */
  elicit?: McpElicitHandler
}

export class McpClient {
  readonly #client: Client

  private constructor(client: Client) {
    this.#client = client
  }

  /** Connects to an MCP server over `transport`. */
  static async connect(
    transport: Transport,
    info: McpClientInfo = DEFAULT_INFO,
    options: McpClientOptions = {},
  ) {
    const elicit = options.elicit
    const client = new Client(
      info,
      elicit ? { capabilities: { elicitation: { form: {}, url: {} } } } : {},
    )
    if (elicit)
      client.setRequestHandler(ElicitRequestSchema, (request, extra) =>
        elicit(request.params, extra.signal),
      )
    await client.connect(transport)
    return new McpClient(client)
  }

  /** The name that the server gives in its handshake. */
  get serverName(): string {
    return this.#client.getServerVersion()?.name ?? 'mcp'
  }

  /** The tools of the server, from each page. */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = []
    let cursor: string | undefined
    do {
      const page = await this.#client.listTools(cursor === undefined ? {} : { cursor })
      for (const tool of page.tools)
        tools.push({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: toJsonObject(tool.inputSchema),
        })
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return tools
  }

  /**
   * Calls a tool. A protocol error throws McpError; a tool error gives `ok: false`. A call with
   * `onProgress` has no time limit: the signal stops it.
   */
  async callTool(
    name: string,
    args: JsonObject,
    options: { signal?: AbortSignal; onProgress?: (message: string) => void } = {},
  ): Promise<McpToolResult> {
    let result: Record<string, unknown>
    try {
      result = await this.#client.callTool({ name, arguments: args }, undefined, {
        ...optional('signal', options.signal),
        ...progressOptions(options.onProgress),
      })
    } catch (error) {
      // The SDK takes its transport away when the connection closes.
      const Failure = this.#client.transport ? McpError : ClosedError
      throw new Failure(`The MCP tool ${name} failed: ${messageOf(error)}`)
    }
    const raw = Array.isArray(result['content']) ? result['content'] : []
    const content = raw.filter(isRecord).map(toContent)
    const structured = result['structuredContent']
    return {
      ok: result['isError'] !== true,
      text: textOfContent(content),
      ...(isRecord(structured) ? { structured: toJsonObject(structured) } : {}),
      content,
    }
  }

  /** The prompts of the server, from each page. */
  async listPrompts(): Promise<McpPrompt[]> {
    const prompts: McpPrompt[] = []
    let cursor: string | undefined
    do {
      const page = await this.#client.listPrompts(cursor === undefined ? {} : { cursor })
      for (const prompt of page.prompts)
        prompts.push({
          name: prompt.name,
          ...optional('description', prompt.description),
          ...optional(
            'arguments',
            prompt.arguments?.map(argument => ({
              name: argument.name,
              ...optional('description', argument.description),
              ...optional('required', argument.required),
            })),
          ),
        })
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return prompts
  }

  /** A prompt with its arguments. Only the text of each message stays. */
  async getPrompt(name: string, args: Record<string, string> = {}): Promise<McpPromptResult> {
    const result = await this.#client.getPrompt({ name, arguments: args })
    return {
      ...optional('description', result.description),
      messages: result.messages.map(message => ({
        role: message.role,
        text: message.content.type === 'text' ? message.content.text : '',
      })),
    }
  }

  /** The resources of the server, from each page. */
  async listResources(): Promise<McpResource[]> {
    const resources: McpResource[] = []
    let cursor: string | undefined
    do {
      const page = await this.#client.listResources(cursor === undefined ? {} : { cursor })
      for (const resource of page.resources)
        resources.push({
          uri: resource.uri,
          name: resource.name,
          ...optional('description', resource.description),
          ...optional('mimeType', resource.mimeType),
        })
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return resources
  }

  /** The contents of a resource. */
  async readResource(uri: string): Promise<McpResourceContent[]> {
    const result = await this.#client.readResource({ uri })
    return result.contents.map(content => ({
      uri: content.uri,
      ...optional('mimeType', content.mimeType),
      ...('text' in content && typeof content.text === 'string' ? { text: content.text } : {}),
      ...('blob' in content && typeof content.blob === 'string' ? { blob: content.blob } : {}),
    }))
  }

  /** The tools as provider tools, with the names of `mcpToolName`. */
  async providerTools(prefix = this.serverName): Promise<ProviderTool[]> {
    return (await this.listTools()).map(tool => ({
      name: mcpToolName(prefix, tool.name),
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  }

  /**
   * A handler for each tool, by its Foreman name. A handler gives the structured content, or
   * the text. A tool error throws McpError. The handlers fit the `tools` of the Node server.
   */
  async toolHandlers(prefix = this.serverName): Promise<Record<string, McpToolHandler>> {
    const handlers: Record<string, McpToolHandler> = {}
    for (const tool of await this.listTools())
      handlers[mcpToolName(prefix, tool.name)] = async args => {
        const result = await this.callTool(tool.name, args)
        if (!result.ok) throw new McpError(result.text || `The MCP tool ${tool.name} failed.`)
        return result.structured ?? result.text
      }
    return handlers
  }

  async close(): Promise<void> {
    await this.#client.close()
  }
}

/** The request options of a call that gives the messages of its progress. */
function progressOptions(onProgress: ((message: string) => void) | undefined): RequestOptions {
  if (!onProgress) return {}
  return {
    onprogress: progress => {
      if (progress.message) onProgress(progress.message)
    },
    // The caller watches the call, and a person can take long to answer.
    timeout: NO_TIMEOUT,
  }
}

const textOfContent = (content: readonly McpContent[]): string =>
  content
    .flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n')

function toContent(block: Record<string, unknown>): McpContent {
  const type = typeof block['type'] === 'string' ? block['type'] : 'unknown'
  if (type === 'text' && typeof block['text'] === 'string') return { type, text: block['text'] }
  return { ...toJsonObject(block), type }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The settings of an MCP server: the attributes of an `mcp-server` resource. */
export type McpServerConfig = McpServerAttributes

export interface McpConnectOptions {
  /** The environment of a stdio server. Default: the safe variables of the SDK. */
  env?: Record<string, string>
  cwd?: string
  /** What happens to the stderr of a stdio server. Default `inherit`. */
  stderr?: StdioServerParameters['stderr']
  /** The fetch of a Streamable HTTP server. Default: the global fetch. */
  fetch?: FetchLike
  /** More headers for a Streamable HTTP server, as `authorization`. */
  headers?: Record<string, string>
  info?: McpClientInfo
  /** Answers the elicitations of the server (see `McpClientOptions`). */
  elicit?: McpElicitHandler
}

/** The stdio transport of a config. Only `@foreman-ts/agent-mcp/node` gives one. */
export type StdioTransportFactory = (
  config: McpServerConfig & { command: string },
  options: McpConnectOptions,
) => Transport

const noStdio: StdioTransportFactory = config => {
  throw new McpError(
    `The MCP server ${config.name} uses stdio, which needs Node. Import connectMcp from @foreman-ts/agent-mcp/node.`,
  )
}

const isBlank = (value: string | null): value is null | '' => value === null || value === ''

/** The transport of an MCP server config. Stdio uses `stdio`; the main entry has none. */
export function createTransport(
  config: McpServerConfig,
  options: McpConnectOptions = {},
  stdio: StdioTransportFactory = noStdio,
): Transport {
  if (config.transport === 'stdio') {
    if (isBlank(config.command)) throw new McpError(`The MCP server ${config.name} has no command.`)
    return stdio({ ...config, command: config.command }, options)
  }
  if (isBlank(config.url)) throw new McpError(`The MCP server ${config.name} has no url.`)
  return new StreamableHTTPClientTransport(new URL(config.url), {
    ...optional('fetch', options.fetch),
    ...(options.headers === undefined ? {} : { requestInit: { headers: options.headers } }),
  })
}

/** Connects to the MCP server of a config. */
export function connectMcp(
  config: McpServerConfig,
  options: McpConnectOptions = {},
  stdio: StdioTransportFactory = noStdio,
): Promise<McpClient> {
  return McpClient.connect(
    createTransport(config, options, stdio),
    options.info,
    optional('elicit', options.elicit),
  )
}

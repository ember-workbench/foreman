// The recording format, version 1 (ADR 0067). A recording is one JSON document: the requests
// of a session to its providers, the chunks of each answer, and the session events. The demo
// and the evals replay it with no network, so the format is stable: a change that breaks it
// makes version 2. The README of the package describes each field.
import { FINISH_REASONS, PROVIDER_CHUNK_TYPES, parseEvent } from '@foreman-ts/protocol'
import type {
  ContentPart,
  JsonObject,
  JsonValue,
  ProviderChunk,
  ProviderMessage,
  ProviderRequest,
  ProviderTool,
  SessionEvent,
  SystemBlock,
} from '@foreman-ts/protocol'

/** The value of the `format` field of each recording. */
export const RECORDING_FORMAT = 'foreman-recording'

/** One request to a provider and the chunks of its answer. */
export interface RecordedExchange {
  /** The `name` of the provider. */
  provider: string
  request: ProviderRequest
  chunks: ProviderChunk[]
  /** True when the signal stopped the stream after these chunks. */
  aborted?: true
}

export interface Recording {
  format: typeof RECORDING_FORMAT
  version: 1
  name: string
  /** The start of the recording, as an ISO 8601 time. */
  recordedAt: string
  /** The exchanges in the order of the requests. */
  exchanges: RecordedExchange[]
  /** The session events in the order of `seq`. */
  events: SessionEvent[]
}

/** The JSON text of a recording: two-space indent and a last newline, for clean diffs. */
export function stringifyRecording(recording: Recording): string {
  return `${JSON.stringify(recording, null, 2)}\n`
}

type Fields = Record<string, unknown>

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

class RecordingError extends Error {
  constructor(path: string, message: string) {
    super(`parseRecording: ${path} ${message}`)
    this.name = 'RecordingError'
  }
}

function objectAt(value: unknown, path: string): Fields {
  if (!isObject(value)) throw new RecordingError(path, 'must be an object')
  return value
}

function arrayAt(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new RecordingError(path, 'must be an array')
  return value
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new RecordingError(path, 'must be a string')
  return value
}

function numberAt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new RecordingError(path, 'must be a number')
  return value
}

function booleanAt(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new RecordingError(path, 'must be true or false')
  return value
}

/** JSON data: null, a boolean, a finite number, a string, an array or a plain object. */
function jsonAt(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return numberAt(value, path)
  if (Array.isArray(value)) return value.map((item, index) => jsonAt(item, `${path}[${index}]`))
  return jsonObjectAt(value, path)
}

function jsonObjectAt(value: unknown, path: string): JsonObject {
  const fields = objectAt(value, path)
  const out: JsonObject = {}
  for (const [key, item] of Object.entries(fields)) out[key] = jsonAt(item, `${path}.${key}`)
  return out
}

/** The optional field `key`, read with `read`, or no field. */
function optional<K extends string, T>(
  fields: Fields,
  key: K,
  path: string,
  read: (value: unknown, path: string) => T,
): { [P in K]?: T } {
  if (fields[key] === undefined) return {}
  const out: { [P in K]?: T } = {}
  out[key] = read(fields[key], `${path}.${key}`)
  return out
}

/** The value when it is one of `values`, or an error that names them. */
function oneOf<T extends string>(values: readonly T[], value: unknown, path: string): T {
  const found = values.find(candidate => candidate === value)
  if (found === undefined) throw new RecordingError(path, `must be one of ${values.join(', ')}`)
  return found
}

/** The fields of a tool call, in a chunk and in a message part. */
function callAt(fields: Fields, path: string) {
  return {
    id: stringAt(fields['id'], `${path}.id`),
    name: stringAt(fields['name'], `${path}.name`),
    arguments: jsonObjectAt(fields['arguments'], `${path}.arguments`),
  }
}

type TextChunkType = 'text-delta' | 'thinking-delta' | 'thinking-signature'

function textChunkAt(type: TextChunkType, fields: Fields, path: string): ProviderChunk {
  return type === 'thinking-signature'
    ? { type, signature: stringAt(fields['signature'], `${path}.signature`) }
    : { type, text: stringAt(fields['text'], `${path}.text`) }
}

function chunkAt(value: unknown, path: string): ProviderChunk {
  const fields = objectAt(value, path)
  const type = oneOf(PROVIDER_CHUNK_TYPES, fields['type'], `${path}.type`)
  switch (type) {
    case 'tool-call':
      return { type, ...callAt(fields, path) }
    case 'usage':
      return {
        type,
        inputTokens: numberAt(fields['inputTokens'], `${path}.inputTokens`),
        outputTokens: numberAt(fields['outputTokens'], `${path}.outputTokens`),
        ...optional(fields, 'cacheReadTokens', path, numberAt),
        ...optional(fields, 'cacheWriteTokens', path, numberAt),
      }
    case 'finish':
      return { type, reason: oneOf(FINISH_REASONS, fields['reason'], `${path}.reason`) }
    case 'error':
      return {
        type,
        message: stringAt(fields['message'], `${path}.message`),
        ...optional(fields, 'retryAfterMs', path, numberAt),
      }
    default:
      return textChunkAt(type, fields, path)
  }
}

function partAt(value: unknown, path: string): ContentPart {
  const fields = objectAt(value, path)
  switch (fields['type']) {
    case 'text':
      return { type: 'text', text: stringAt(fields['text'], `${path}.text`) }
    case 'tool-call':
      return { type: 'tool-call', ...callAt(fields, path) }
    case 'tool-result':
      return {
        type: 'tool-result',
        id: stringAt(fields['id'], `${path}.id`),
        result: stringAt(fields['result'], `${path}.result`),
        ...optional(fields, 'isError', path, booleanAt),
      }
    case 'image':
      return {
        type: 'image',
        mediaType: stringAt(fields['mediaType'], `${path}.mediaType`),
        data: stringAt(fields['data'], `${path}.data`),
      }
    case 'thinking':
      return {
        type: 'thinking',
        text: stringAt(fields['text'], `${path}.text`),
        signature: stringAt(fields['signature'], `${path}.signature`),
      }
    default:
      throw new RecordingError(
        `${path}.type`,
        'must be text, tool-call, tool-result, image or thinking',
      )
  }
}

function messageAt(value: unknown, path: string): ProviderMessage {
  const fields = objectAt(value, path)
  const role = fields['role']
  if (role !== 'user' && role !== 'assistant')
    throw new RecordingError(`${path}.role`, 'must be user or assistant')
  return {
    role,
    content: arrayAt(fields['content'], `${path}.content`).map((part, index) =>
      partAt(part, `${path}.content[${index}]`),
    ),
    ...optional(fields, 'cache', path, booleanAt),
  }
}

function systemAt(value: unknown, path: string): SystemBlock[] {
  return arrayAt(value, path).map((block, index) => {
    const at = `${path}[${index}]`
    const fields = objectAt(block, at)
    return {
      text: stringAt(fields['text'], `${at}.text`),
      ...optional(fields, 'cache', at, booleanAt),
    }
  })
}

function toolsAt(value: unknown, path: string): ProviderTool[] {
  return arrayAt(value, path).map((tool, index) => {
    const at = `${path}[${index}]`
    const fields = objectAt(tool, at)
    return {
      name: stringAt(fields['name'], `${at}.name`),
      description: stringAt(fields['description'], `${at}.description`),
      inputSchema: jsonObjectAt(fields['inputSchema'], `${at}.inputSchema`),
    }
  })
}

function requestAt(value: unknown, path: string): ProviderRequest {
  const fields = objectAt(value, path)
  return {
    model: stringAt(fields['model'], `${path}.model`),
    ...optional(fields, 'system', path, systemAt),
    messages: arrayAt(fields['messages'], `${path}.messages`).map((message, index) =>
      messageAt(message, `${path}.messages[${index}]`),
    ),
    ...optional(fields, 'tools', path, toolsAt),
    ...optional(fields, 'maxTokens', path, numberAt),
    ...optional(fields, 'temperature', path, numberAt),
  }
}

function exchangeAt(value: unknown, path: string): RecordedExchange {
  const fields = objectAt(value, path)
  const exchange: RecordedExchange = {
    provider: stringAt(fields['provider'], `${path}.provider`),
    request: requestAt(fields['request'], `${path}.request`),
    chunks: arrayAt(fields['chunks'], `${path}.chunks`).map((chunk, index) =>
      chunkAt(chunk, `${path}.chunks[${index}]`),
    ),
  }
  if (fields['aborted'] === true) exchange.aborted = true
  else if (fields['aborted'] !== undefined)
    throw new RecordingError(`${path}.aborted`, 'must be true')
  return exchange
}

/**
 * Reads a recording from its JSON text or from parsed JSON. It checks the format, the version,
 * each chunk, and each session event with `parseEvent`. It throws on the first problem, with
 * its path.
 */
export function parseRecording(input: unknown): Recording {
  let value = input
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input)
    } catch {
      throw new Error('parseRecording: the text is not JSON')
    }
  }
  const fields = objectAt(value, 'the recording')
  if (fields['format'] !== RECORDING_FORMAT)
    throw new RecordingError('format', `must be "${RECORDING_FORMAT}"`)
  if (fields['version'] !== 1) throw new RecordingError('version', 'must be 1')
  const events = arrayAt(fields['events'], 'events').map((event, index) => {
    const from = isObject(event) && event['type'] === 'tool.result' ? 'client' : 'server'
    const parsed = parseEvent(event, { from })
    if (!parsed.ok)
      throw new RecordingError(
        `events[${index}]${parsed.error.path === '' ? '' : `.${parsed.error.path}`}`,
        parsed.error.message,
      )
    return parsed.event
  })
  return {
    format: RECORDING_FORMAT,
    version: 1,
    name: stringAt(fields['name'], 'name'),
    recordedAt: stringAt(fields['recordedAt'], 'recordedAt'),
    exchanges: arrayAt(fields['exchanges'], 'exchanges').map((exchange, index) =>
      exchangeAt(exchange, `exchanges[${index}]`),
    ),
    events,
  }
}

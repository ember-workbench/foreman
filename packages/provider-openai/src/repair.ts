// Tool-call repair for open models (ADR 0004, ADR 0019). Open models on OpenAI-compatible
// servers do not always follow the tool-call format. Some put broken JSON in the arguments.
// Some write the call in the text: in `<tool_call>` tags (Hermes, Qwen), after
// `[TOOL_CALLS]` (Mistral) or `<|python_tag|>` (Llama), or as JSON, in a code fence or not.
import type { JsonObject, JsonValue } from '@foreman-ts/protocol'

function tryParse(text: string): JsonValue | undefined {
  try {
    const value: JsonValue = JSON.parse(text)
    return value
  } catch {
    return undefined
  }
}

const WORDS: Record<string, string> = { True: 'true', False: 'false', None: 'null' }
const CLOSE: Record<string, string> = { '{': '}', '[': ']' }

/** Reads the character or the escape at `index` of a string. Gives it for JSON, and the next index. */
function readChar(text: string, index: number, quote: string): [string, number] {
  const char = text[index]
  if (char === '\\' && index + 1 < text.length) {
    const next = text[index + 1]
    // A single-quoted string can escape its quote; JSON does not need that escape.
    return [quote === "'" && next === "'" ? "'" : `\\${next}`, index + 2]
  }
  return [quote === "'" && char === '"' ? '\\"' : char, index + 1]
}

/** Reads a string from `start` (a quote). Gives it as a JSON string, and the next index. */
function readString(text: string, start: number): [string, number] {
  const quote = text[start]
  let value = ''
  let index = start + 1
  while (index < text.length && text[index] !== quote) {
    const [piece, next] = readChar(text, index, quote)
    value += piece
    index = next
  }
  return [`"${value}"`, index + 1]
}

interface NormalizeState {
  out: string
  stack: string[]
  /** The first value is complete. */
  done: boolean
}

/** Adds a bracket to the output. A closing bracket can end the first value. */
function addBracket(char: string, state: NormalizeState): void {
  if (char === '{' || char === '[') {
    state.stack.push(char)
    state.out += char
    return
  }
  state.out = state.out.replace(/,\s*$/, '')
  state.stack.pop()
  state.out += char
  if (state.stack.length === 0) state.done = true
}

const wordAt = (text: string, index: number): string =>
  /^[A-Za-z_]+/.exec(text.slice(index))?.[0] ?? text[index]

/** Adds the part of the text at `index` to the output. Gives the next index. */
function normalizeStep(text: string, index: number, state: NormalizeState): number {
  const char = text[index]
  if (char === '"' || char === "'") {
    const [value, next] = readString(text, index)
    state.out += value
    return next
  }
  if (/[A-Za-z_]/.test(char)) {
    const word = wordAt(text, index)
    state.out += WORDS[word] ?? word
    return index + word.length
  }
  if ('{[}]'.includes(char)) addBracket(char, state)
  else state.out += char
  return index + 1
}

/**
 * Makes JSON from almost-JSON: single quotes, Python values (True, False, None), trailing
 * commas, and brackets and strings that are not closed. It stops after the first value.
 */
function normalize(text: string): string {
  const state: NormalizeState = { out: '', stack: [], done: false }
  let index = 0
  while (index < text.length && !state.done) index = normalizeStep(text, index, state)
  if (state.done) return state.out
  let out = state.out.replace(/,\s*$/, '')
  while (state.stack.length > 0) out += CLOSE[state.stack.pop() ?? '{']
  return out
}

/** A JSON value in a JSON string is parsed again. */
function unwrap(value: JsonValue): JsonValue {
  if (typeof value !== 'string') return value
  const inner = tryParse(value.trim())
  return inner !== undefined && typeof inner === 'object' ? inner : value
}

/**
 * Parses the JSON that a model wrote, and repairs it when it can. An empty text is an empty
 * object. Gives undefined when no repair works.
 */
export function repairJson(text: string): JsonValue | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return {}
  const direct = tryParse(trimmed)
  if (direct !== undefined) return unwrap(direct)
  let body = trimmed
  const fence = /```[\w-]*\s*([\s\S]*?)(?:```|$)/.exec(body)
  if (fence) body = fence[1]
  const start = body.search(/[[{]/)
  if (start < 0) return undefined
  const value = tryParse(normalize(body.slice(start)))
  return value === undefined ? undefined : unwrap(value)
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The arguments as an object, or undefined. */
export function repairArguments(value: JsonValue | undefined): JsonObject | undefined {
  if (value === undefined || value === null) return {}
  const parsed = typeof value === 'string' ? repairJson(value) : value
  return isObject(parsed) ? parsed : undefined
}

/** A tool call that a model wrote in its text. */
export interface TextToolCall {
  name: string
  arguments: JsonObject
}

function toCall(value: JsonValue | undefined, tools: ReadonlySet<string>): TextToolCall | null {
  if (!isObject(value) || typeof value.name !== 'string' || !tools.has(value.name)) return null
  const args = repairArguments(value.arguments ?? value.parameters ?? value.input)
  return args ? { name: value.name, arguments: args } : null
}

const TAG = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g
const PREFIXES = ['[TOOL_CALLS]', '<|python_tag|>']

/** Reads the `<tool_call>` tags of the text. Gives null when a tag has no valid call. */
function parseTagged(
  text: string,
  tools: ReadonlySet<string>,
): { text: string; calls: TextToolCall[] } | null {
  const calls: TextToolCall[] = []
  for (const match of text.matchAll(TAG)) {
    const call = toCall(repairJson(match[1]), tools)
    if (!call) return null
    calls.push(call)
  }
  return { text: text.replace(TAG, '').trim(), calls }
}

/** Reads the calls of JSON text, with or without a marker. Gives null when no call is valid. */
function parseBare(
  text: string,
  tools: ReadonlySet<string>,
): { text: string; calls: TextToolCall[] } | null {
  let body = text.trim()
  for (const prefix of PREFIXES) if (body.startsWith(prefix)) body = body.slice(prefix.length)
  const value = repairJson(body)
  const calls: TextToolCall[] = []
  for (const item of Array.isArray(value) ? value : [value]) {
    const call = toCall(item, tools)
    if (!call) return null
    calls.push(call)
  }
  return calls.length > 0 ? { text: '', calls } : null
}

/**
 * Reads the tool calls that a model wrote in its text. Each call must name a known tool.
 * Gives the calls and the text that is not a call, or null when the text has no valid call.
 */
export function parseToolCallsInText(
  text: string,
  tools: ReadonlySet<string>,
): { text: string; calls: TextToolCall[] } | null {
  return text.includes('<tool_call>') ? parseTagged(text, tools) : parseBare(text, tools)
}

const MARKERS = ['<tool_call>', ...PREFIXES]

/** Does the text start with a marker (`hold`), or can it become one (`wait`)? */
function markerKind(text: string): 'hold' | 'wait' | 'no' {
  for (const marker of MARKERS) {
    if (text.startsWith(marker)) return 'hold'
    if (marker.startsWith(text)) return 'wait'
  }
  return 'no'
}

/** Can the start of the answer be a call? `hold` holds the rest; `wait` needs more text. */
function startKind(text: string): 'hold' | 'wait' | 'no' {
  if (text === '') return 'wait'
  if (text.startsWith('{') || text.startsWith('```') || /^\[\s*\{/.test(text)) return 'hold'
  if (/^\[\s*$/.test(text) || '```'.startsWith(text)) return 'wait'
  return markerKind(text)
}

/** The length of the longest end of the text that is the start of a marker. */
function partialMarker(text: string): number {
  for (let length = Math.min(text.length, 13); length > 0; length--) {
    const end = text.slice(-length)
    if (MARKERS.some(marker => marker.startsWith(end))) return length
  }
  return 0
}

/**
 * Scans the streamed text for tool calls. Plain text goes out at once. From the start of a
 * possible call (a marker, or JSON at the start of the answer), the scanner holds the text
 * until the end, and then gives the calls, or the text when it has no valid call.
 */
export class TextToolCallScanner {
  readonly #tools: ReadonlySet<string>
  #buffer = ''
  #held = false
  #started = false

  constructor(tools: ReadonlySet<string>) {
    this.#tools = tools
  }

  /** Adds a delta and gives the text that can go out now. */
  push(delta: string): string {
    if (this.#held) {
      this.#buffer += delta
      return ''
    }
    const pending = this.#buffer + delta
    this.#buffer = ''
    if (!this.#started) {
      const kind = startKind(pending.trimStart())
      if (kind !== 'no') {
        this.#buffer = pending
        this.#held = kind === 'hold'
        return ''
      }
    }
    const at = Math.min(...MARKERS.map(marker => pending.indexOf(marker)).filter(i => i >= 0))
    if (Number.isFinite(at)) {
      this.#held = true
      this.#buffer = pending.slice(at)
      return this.#emit(pending.slice(0, at))
    }
    const keep = partialMarker(pending)
    this.#buffer = pending.slice(pending.length - keep)
    return this.#emit(pending.slice(0, pending.length - keep))
  }

  #emit(text: string): string {
    if (text.trim()) this.#started = true
    return text
  }

  /** Ends the stream: gives the held text and the calls. */
  end(): { text: string; calls: TextToolCall[] } {
    const held = this.#buffer
    this.#buffer = ''
    if (!this.#held) return { text: held, calls: [] }
    return parseToolCallsInText(held, this.#tools) ?? { text: held, calls: [] }
  }
}

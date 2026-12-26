// The history of a session for the model (ADR 0113). A server keeps each message as a
// `message` resource with parts. A `tool-call` part has only the id of its `tool-call`
// resource, and a `tool-result` part has the result. `modelHistory` gives the provider
// messages back, with each tool call and its result, so the model sees what its tools did in
// the earlier turns. `storedMessage` is the other direction.
import type {
  ContentPart,
  JsonObject,
  JsonValue,
  MessagePart,
  ProviderMessage,
} from '@foreman-ts/protocol'

/** A stored message: the role and the parts of a `message` resource. */
export interface StoredMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  parts: readonly MessagePart[]
}

/** The name and the arguments of a stored tool call (a `tool-call` resource). */
export interface StoredToolCall {
  name: string
  arguments: JsonObject
}

type Call = Extract<ContentPart, { type: 'tool-call' }>
type Thinking = Extract<ContentPart, { type: 'thinking' }>
type Result = Extract<ContentPart, { type: 'tool-result' }>

const resultText = (result: JsonValue | undefined) =>
  typeof result === 'string' ? result : JSON.stringify(result ?? null)

function resultOf(part: Extract<MessagePart, { type: 'tool-result' }>): Result {
  return typeof part.error === 'string'
    ? { type: 'tool-result', id: part.toolCall, result: part.error, isError: true }
    : { type: 'tool-result', id: part.toolCall, result: resultText(part.result) }
}

/** Adds the results of the tool messages after `index` to `results`. Gives the last index. */
function collectResults(
  messages: readonly StoredMessage[],
  index: number,
  results: Map<string, Result>,
): number {
  let last = index
  while (messages[last + 1]?.role === 'tool') {
    last += 1
    for (const part of messages[last].parts)
      if (part.type === 'tool-result') results.set(part.toolCall, resultOf(part))
  }
  return last
}

const textsOf = (message: StoredMessage): ContentPart[] =>
  message.parts.flatMap(part =>
    part.type === 'text' && part.text !== '' ? [{ type: 'text' as const, text: part.text }] : [],
  )

/** The tool calls of a message that have a result and a stored call. */
function callsOf(
  message: StoredMessage,
  results: ReadonlyMap<string, Result>,
  toolCall: (id: string) => StoredToolCall | undefined,
): Call[] {
  return message.parts.flatMap((part): Call[] => {
    if (part.type !== 'tool-call' || !results.has(part.toolCall)) return []
    const stored = toolCall(part.toolCall)
    return stored
      ? [{ type: 'tool-call', id: part.toolCall, name: stored.name, arguments: stored.arguments }]
      : []
  })
}

/** The user message with the results of the calls, when there is one. */
function resultsOf(calls: Call[], results: ReadonlyMap<string, Result>): ProviderMessage[] {
  const content = calls.flatMap(call => results.get(call.id) ?? [])
  return content.length > 0 ? [{ role: 'user', content }] : []
}

/** The signed thinking parts of a message. An unsigned one is left out. */
const thinkingOf = (message: StoredMessage): Thinking[] =>
  message.parts.flatMap((part): Thinking[] =>
    part.type === 'thinking' && typeof part.signature === 'string'
      ? [{ type: 'thinking', text: part.text, signature: part.signature }]
      : [],
  )

/**
 * The provider messages of a stored history. System messages and parts that a model cannot
 * read (`ui`, `file`) are left out. A signed `thinking` part stays first in its assistant
 * message, unchanged, because the provider checks the signature; an unsigned one is left out. A tool call stays only when its result follows
 * it before the next user or assistant message, and a result stays only after its call: the
 * Anthropic and OpenAI APIs refuse a call with no result (a cancelled turn) and a result with
 * no call. The results of one assistant message become one user message.
 */
export function modelHistory(
  messages: readonly StoredMessage[],
  toolCall: (id: string) => StoredToolCall | undefined,
): ProviderMessage[] {
  const history: ProviderMessage[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'system' || message.role === 'tool') continue
    const texts = textsOf(message)
    if (message.role === 'user') {
      if (texts.length > 0) history.push({ role: 'user', content: texts })
      continue
    }
    // The results of the tool messages just after this assistant message.
    const results = new Map<string, Result>()
    index = collectResults(messages, index, results)
    const calls = callsOf(message, results, toolCall)
    if (texts.length + calls.length > 0)
      history.push({ role: 'assistant', content: [...thinkingOf(message), ...texts, ...calls] })
    history.push(...resultsOf(calls, results))
  }
  return history
}

/** The part to store, or no part for one that a store does not keep (an image). */
function storedPart(part: ContentPart, toolCallId: (id: string) => string): MessagePart[] {
  switch (part.type) {
    case 'text':
      return [{ type: 'text', text: part.text }]
    case 'thinking':
      return [{ type: 'thinking', text: part.text, signature: part.signature }]
    case 'tool-call':
      return [{ type: 'tool-call', toolCall: toolCallId(part.id) }]
    case 'tool-result':
      return [
        {
          type: 'tool-result',
          toolCall: toolCallId(part.id),
          result: part.isError ? null : part.result,
          error: part.isError ? part.result : null,
        },
      ]
    default:
      return []
  }
}

/**
 * The role and the parts of a message of the turn, to store. A tool call becomes a `tool-call`
 * part with the id of its resource (`toolCallId` maps the id of the model to it). A message of
 * tool results becomes a `tool` message of `tool-result` parts.
 */
export function storedMessage(
  message: ProviderMessage,
  toolCallId: (id: string) => string,
): { role: 'user' | 'assistant' | 'tool'; parts: MessagePart[] } {
  const parts = message.content.flatMap(part => storedPart(part, toolCallId))
  const results = message.content.some(part => part.type === 'tool-result')
  return { role: results ? 'tool' : message.role, parts }
}

// The tool bridge (ADR 0154): an SDK agent runs its own tool loop, and calls a Foreman tool
// through a function of the SDK (`execute`, a tool handler). That function waits while the
// turn of the adapter decides the call (the argument check, the approval policy and a person)
// and runs it with the tool router of `AgentTurn`. The body of the adapter reads the stream
// of the SDK and the calls of the bridge at the same time, so the SDK can wait for a result.
import type { JsonObject } from '@foreman-ts/protocol'
import type { AgentEvent, AgentTurn } from '@foreman-ts/core'

/** The result of a Foreman tool call, for the SDK. */
export interface BridgeOutcome {
  ok: boolean
  /** The result text, or the error for the model. */
  text: string
}

interface Request {
  id: string
  name: string
  args: JsonObject
  resolve(outcome: BridgeOutcome): void
}

export class ToolBridge {
  readonly turn: AgentTurn
  #requests: Request[] = []
  #wake: (() => void) | null = null
  #count = 0

  constructor(turn: AgentTurn) {
    this.turn = turn
  }

  /** Asks the turn to run a Foreman tool. `id` is the id of the SDK; without it, a new one. */
  call(name: string, args: JsonObject, id?: string): Promise<BridgeOutcome> {
    this.#count += 1
    const callId = id ?? `${this.turn.input.turnId}-call-${this.#count}`
    return new Promise(resolve => {
      this.#requests.push({ id: callId, name, args, resolve })
      this.#wake?.()
      this.#wake = null
    })
  }

  /** The same as `call`, but it throws the error of a failed call (for an SDK `execute`). */
  async execute(name: string, args: JsonObject, id?: string): Promise<string> {
    const outcome = await this.call(name, args, id)
    if (!outcome.ok) throw new Error(outcome.text)
    return outcome.text
  }

  #next(): Promise<Request> {
    const request = this.#requests.shift()
    if (request) return Promise.resolve(request)
    return new Promise(resolve => {
      this.#wake = () => resolve(this.#next())
    })
  }

  /**
   * Gives the events of each item of the source, and runs each call of the bridge between them.
   * It ends when the source ends. When it ends before that, it closes the source.
   */
  async *merge<T>(
    source: AsyncIterable<T>,
    handle: (item: T) => Iterable<AgentEvent> | AsyncIterable<AgentEvent>,
  ): AsyncGenerator<AgentEvent> {
    const iterator = source[Symbol.asyncIterator]()
    let item = iterator.next().then(result => ({ kind: 'item' as const, result }))
    let call = this.#next().then(request => ({ kind: 'call' as const, request }))
    let ended = false
    try {
      for (;;) {
        const next = await Promise.race([item, call])
        if (next.kind === 'call') {
          call = this.#next().then(request => ({ kind: 'call' as const, request }))
          yield* this.#run(next.request)
          continue
        }
        if (next.result.done) {
          ended = true
          return
        }
        yield* handle(next.result.value)
        item = iterator.next().then(result => ({ kind: 'item' as const, result }))
      }
    } finally {
      // The SDK can still work, for example in a child process: tell it that nobody reads.
      if (!ended) iterator.return?.().catch(() => undefined)
    }
  }

  async *#run(request: Request): AsyncGenerator<AgentEvent> {
    const turn = this.turn
    yield* turn.toolCall(request.id, request.name, request.args, { local: true })
    const parts = yield* turn.runTools()
    const part = parts.find(item => item.type === 'tool-result' && item.id === request.id)
    request.resolve(
      part?.type === 'tool-result'
        ? { ok: part.isError !== true, text: part.result }
        : { ok: false, text: 'The call has no result.' },
    )
  }
}

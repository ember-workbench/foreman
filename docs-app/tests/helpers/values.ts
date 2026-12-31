import type { EnvConfig } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { ForemanHarness } from '@foreman-ts/test-support'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'

/**
 * The checks of a guide sample that has no component: a harness that reads a value, so the
 * test uses the `should` matchers (`await value(() => x).read.should.equal(4)`). It reads no
 * element.
 */
export class ValueHarness<T> extends ForemanHarness {
  readonly #read: () => T | Promise<T>

  constructor(env: EnvConfig, read: () => T | Promise<T>) {
    super(env)
    this.#read = read
  }

  /** The value, read again at each check. */
  async read(): Promise<T> {
    return this.#read()
  }
}

/** A harness on a value of the page of the test. */
export function value<T>(read: () => T | Promise<T>): ValueHarness<T> {
  return new ValueHarness(ember(), read)
}

/**
 * Runs one case of a contract suite, and checks that it passes. A case gives nothing when it
 * passes, and throws the check that failed.
 */
export async function passes(run: () => Promise<void>): Promise<void> {
  const outcome = await run().then(
    () => 'passed',
    (error: unknown) => String(error),
  )
  await value(() => outcome).read.should.equal('passed')
}

/** The events and the result of one agent turn. */
export interface TurnRun {
  events: AgentEvent[]
  result: TurnResult
}

/** Runs a turn to its end. */
export async function runTurn(turn: AsyncGenerator<AgentEvent, TurnResult>): Promise<TurnRun> {
  const events: AgentEvent[] = []
  let next = await turn.next()
  while (next.done !== true) {
    events.push(next.value)
    next = await turn.next()
  }
  return { events, result: next.value }
}

/** The checks of an agent turn: its text, its tool calls and its result. */
export class TurnRunHarness extends ForemanHarness {
  readonly #run: Promise<TurnRun>

  constructor(env: EnvConfig, turn: AsyncGenerator<AgentEvent, TurnResult>) {
    super(env)
    this.#run = runTurn(turn)
  }

  /** The text of the `text-delta` events. */
  async text(): Promise<string> {
    const { events } = await this.#run
    return events.map(event => (event.type === 'text-delta' ? event.text : '')).join('')
  }

  /** The names of the tool calls, in order. */
  async toolCalls(): Promise<string[]> {
    const { events } = await this.#run
    return events.flatMap(event => (event.type === 'tool-call' ? [event.name] : []))
  }

  /** The types of the events, in order. */
  async eventTypes(): Promise<string[]> {
    return (await this.#run).events.map(event => event.type)
  }

  /** The state of the turn at its end: `done`, `error` or `cancelled`. */
  async state(): Promise<string> {
    return (await this.#run).result.state
  }

  /** The cost of the turn in USD. */
  async costUsd(): Promise<number> {
    return (await this.#run).result.costUsd
  }
}

/** A harness on one turn of an agent: `await turnOf(agent.run(input)).text.should.equal('Hi')`. */
export function turnOf(turn: AsyncGenerator<AgentEvent, TurnResult>): TurnRunHarness {
  return new TurnRunHarness(ember(), turn)
}

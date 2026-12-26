// The checks of an eval case (ADR 0068). A check reads the run of a case and gives true, or the
// reason that it fails.
import type { JsonObject, JsonValue, TurnState } from '@foreman-ts/protocol'
import type { CaseRun } from './runner'

/** The result of one check. The message is empty when the check passes. */
export interface CheckResult {
  name: string
  pass: boolean
  message: string
  /** What the check cost, for a check that asks a model (`llmJudge`). */
  costUsd?: number
}

/** What a test gives: true, the reason that it fails, or a verdict with a cost. */
export type CheckOutcome = true | string | { pass: boolean; message: string; costUsd: number }

/** A check of a case: a name for the report and a test of the run. */
export interface Check {
  readonly name: string
  /** Gives true when the run passes, or a sentence that tells why it fails. It can be async. */
  test(run: CaseRun): CheckOutcome | Promise<CheckOutcome>
}

/** A check with a name and a test of your own. */
export function check(
  name: string,
  test: (run: CaseRun) => CheckOutcome | Promise<CheckOutcome>,
): Check {
  return { name, test }
}

const quoted = (needle: string | RegExp) =>
  typeof needle === 'string' ? JSON.stringify(needle) : String(needle)

// `search` starts at the beginning each time. `test` keeps its place in a pattern with the flag g.
const matches = (text: string, needle: string | RegExp) =>
  typeof needle === 'string' ? text.includes(needle) : text.search(needle) !== -1

const theText = (run: CaseRun) => `The text is ${JSON.stringify(run.text)}.`

/** The text of the answer contains the string, or matches the pattern. */
export function textContains(needle: string | RegExp): Check {
  return check(`text contains ${quoted(needle)}`, run =>
    matches(run.text, needle) ? true : theText(run),
  )
}

/** The text of the answer does not contain the string, and does not match the pattern. */
export function textExcludes(needle: string | RegExp): Check {
  return check(`text does not contain ${quoted(needle)}`, run =>
    matches(run.text, needle) ? theText(run) : true,
  )
}

/** True when each field of `expected` is in `actual` with an equal value. */
function includes(actual: JsonValue, expected: JsonValue): boolean {
  if (typeof expected !== 'object' || expected === null) return actual === expected
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => includes(actual[index] ?? null, item))
    )
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false
  return Object.entries(expected).every(
    ([key, value]) => key in actual && includes(actual[key] ?? null, value),
  )
}

const calledTools = (run: CaseRun) =>
  run.toolCalls.length === 0
    ? 'The tools called: none.'
    : `The tools called: ${run.toolCalls
        .map(call => `${call.name} ${JSON.stringify(call.arguments)}`)
        .join(', ')}.`

/** The model called the tool, with arguments that include `args` when it is given. */
export function toolCalled(name: string, args?: JsonObject): Check {
  return check(`tool ${name} called`, run =>
    run.toolCalls.some(
      call => call.name === name && (args === undefined || includes(call.arguments, args)),
    )
      ? true
      : calledTools(run),
  )
}

/** The model did not call the tool. */
export function toolNotCalled(name: string): Check {
  return check(`tool ${name} not called`, run =>
    run.toolCalls.some(call => call.name === name) ? calledTools(run) : true,
  )
}

/** The turn ended in the state. */
export function turnState(state: TurnState): Check {
  return check(`state is ${state}`, run =>
    run.result.state === state ? true : `The state is ${run.result.state}.`,
  )
}

/** The turn made at most `max` requests to the model. */
export function maxSteps(max: number): Check {
  return check(`at most ${max} steps`, run =>
    run.result.steps <= max ? true : `The turn made ${run.result.steps} steps.`,
  )
}

/** The turn used at most `max` input tokens (with the cache reads and writes). */
export function maxInputTokens(max: number): Check {
  return check(`at most ${max} input tokens`, run =>
    run.result.usage.inputTokens <= max
      ? true
      : `The turn used ${run.result.usage.inputTokens} input tokens.`,
  )
}

/** The turn used at most `max` output tokens. */
export function maxOutputTokens(max: number): Check {
  return check(`at most ${max} output tokens`, run =>
    run.result.usage.outputTokens <= max
      ? true
      : `The turn used ${run.result.usage.outputTokens} output tokens.`,
  )
}

/** The turn cost at most `max` US dollars. */
export function maxCostUsd(max: number): Check {
  return check(`cost at most ${max} USD`, run =>
    run.result.costUsd <= max ? true : `The turn cost ${round(run.result.costUsd)} USD.`,
  )
}

/** The case took at most `max` milliseconds. */
export function maxDurationMs(max: number): Check {
  return check(`at most ${max} ms`, run =>
    run.durationMs <= max ? true : `The case took ${run.durationMs} ms.`,
  )
}

/** A cost with no float noise: at most 8 significant digits. */
function round(value: number): number {
  return Number(value.toPrecision(8))
}

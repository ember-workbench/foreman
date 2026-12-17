// `runEval` (ADR 0116): the eval runner on a config of plain data, for a file that the CLI
// (`foreman eval`) reads. Each check is a spec with a `type`; `judge` specs use the judge of
// the config.
import type { Approver, Provider } from '@foreman-ts/core'
import type { JsonObject, ProviderMessage, TurnState } from '@foreman-ts/protocol'
import { TURN_STATES } from '@foreman-ts/protocol'
import type { Check } from './checks'
import {
  maxCostUsd,
  maxDurationMs,
  maxInputTokens,
  maxOutputTokens,
  maxSteps,
  textContains,
  textExcludes,
  toolCalled,
  toolNotCalled,
  turnState,
} from './checks'
import { llmJudge } from './judge'
import type { AgentTarget, EvalCase, EvalReport, ProviderTarget } from './runner'
import { runEvals } from './runner'

/** A check as data. `text` is a plain string; `pattern` (with `flags`) is a regular expression. */
export type CheckSpec =
  | { type: 'textContains' | 'textExcludes'; text?: string; pattern?: string; flags?: string }
  | { type: 'toolCalled'; name: string; arguments?: JsonObject }
  | { type: 'toolNotCalled'; name: string }
  | { type: 'turnState'; state: TurnState }
  | {
      type: 'maxSteps' | 'maxInputTokens' | 'maxOutputTokens' | 'maxCostUsd' | 'maxDurationMs'
      max: number
    }
  | { type: 'judge'; rubric: string; name?: string }

export interface EvalCaseSpec {
  name: string
  input: string | readonly ProviderMessage[]
  checks: readonly CheckSpec[]
  /** Approve (true) or deny (false, the default) each `ask` tool call. */
  approve?: boolean
}

export type EvalConfig = (AgentTarget | ProviderTarget) & {
  cases: readonly EvalCaseSpec[]
  /** The judge model of the `judge` checks. */
  judge?: { provider: Provider; model: string }
  signal?: AbortSignal
  now?: () => number
}

const MAX_CHECKS = {
  maxSteps,
  maxInputTokens,
  maxOutputTokens,
  maxCostUsd,
  maxDurationMs,
} as const

/** A string field of a spec from a file, or an error with the path. */
function field(value: unknown, name: string, where: string): string {
  if (typeof value !== 'string') throw new Error(`runEval: ${where} needs a string "${name}".`)
  return value
}

function needle(spec: { text?: string; pattern?: string; flags?: string }, where: string) {
  if (typeof spec.pattern === 'string')
    try {
      return new RegExp(spec.pattern, spec.flags)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`runEval: ${where} has a pattern that is not valid: ${reason}`, {
        cause: error,
      })
    }
  if (typeof spec.text === 'string') return spec.text
  throw new Error(`runEval: ${where} needs "text" or "pattern".`)
}

function turnStateOf(spec: CheckSpec & { type: 'turnState' }, where: string): Check {
  const state = TURN_STATES.find(item => item === spec.state)
  if (state === undefined)
    throw new Error(`runEval: ${where} needs a "state" of ${TURN_STATES.join(', ')}.`)
  return turnState(state)
}

function maxCheckOf(spec: CheckSpec & { type: keyof typeof MAX_CHECKS }, where: string): Check {
  if (typeof spec.max !== 'number') throw new Error(`runEval: ${where} needs a number "max".`)
  return MAX_CHECKS[spec.type](spec.max)
}

function judgeCheckOf(
  spec: CheckSpec & { type: 'judge' },
  config: EvalConfig,
  where: string,
): Check {
  if (!config.judge)
    throw new Error(`runEval: ${where} is a judge check, and the config has no judge.`)
  return llmJudge({
    ...config.judge,
    rubric: field(spec.rubric, 'rubric', where),
    ...(spec.name === undefined ? {} : { name: spec.name }),
  })
}

function basicCheckOf(
  spec: Extract<
    CheckSpec,
    { type: 'textContains' | 'textExcludes' | 'toolCalled' | 'toolNotCalled' }
  >,
  where: string,
): Check {
  switch (spec.type) {
    case 'textContains':
      return textContains(needle(spec, where))
    case 'textExcludes':
      return textExcludes(needle(spec, where))
    case 'toolCalled':
      return toolCalled(field(spec.name, 'name', where), spec.arguments)
    case 'toolNotCalled':
      return toolNotCalled(field(spec.name, 'name', where))
    default: {
      const type: unknown = (spec as { type?: unknown }).type
      throw new Error(`runEval: ${where} has the unknown type ${JSON.stringify(type)}.`)
    }
  }
}

function checkOf(spec: CheckSpec, config: EvalConfig, where: string): Check {
  switch (spec.type) {
    case 'turnState':
      return turnStateOf(spec, where)
    case 'maxSteps':
    case 'maxInputTokens':
    case 'maxOutputTokens':
    case 'maxCostUsd':
    case 'maxDurationMs':
      return maxCheckOf(spec, where)
    case 'judge':
      return judgeCheckOf(spec, config, where)
    default:
      return basicCheckOf(spec, where)
  }
}

const approveAll: Approver = async () => ({ approved: true })

/** Runs the cases of a config of plain data, and gives the report. */
export async function runEval(config: EvalConfig): Promise<EvalReport> {
  const cases = config.cases.map((spec, index): EvalCase => ({
    name: spec.name,
    input: spec.input,
    checks: spec.checks.map((check, at) => checkOf(check, config, `cases[${index}].checks[${at}]`)),
    ...(spec.approve ? { approve: approveAll } : {}),
  }))
  const { cases: _specs, judge: _judge, ...options } = config
  return runEvals({ ...options, cases })
}

// The eval runner (ADR 0068). It runs each case as one turn of an agent, keeps what the turn
// did, and runs the checks of the case on it. The report has the result of each check and the
// token and cost totals.
import { LoopAgent } from '@foreman-ts/core'
import type {
  Agent,
  AgentEvent,
  Approver,
  LoopAgentConfig,
  Provider,
  TurnResult,
} from '@foreman-ts/core'
import type { JsonObject, ProviderMessage, TurnState, Usage } from '@foreman-ts/protocol'
import type { Check, CheckOutcome, CheckResult } from './checks'

/** One case: an input and the checks of its result. */
export interface EvalCase {
  name: string
  /** The user message, or the full history with the new user message last. */
  input: string | readonly ProviderMessage[]
  checks: readonly Check[]
  /** Decides each `ask` tool call of the case. Without it, the runner denies each one. */
  approve?: Approver
}

/** A tool call of the model in a case. */
export interface CaseToolCall {
  id: string
  name: string
  arguments: JsonObject
}

/** What one case did. The checks read it. */
export interface CaseRun {
  case: EvalCase
  /** The text of all the answers of the model in the turn. */
  text: string
  toolCalls: CaseToolCall[]
  events: AgentEvent[]
  result: TurnResult
  durationMs: number
}

/** The result of one case. */
export interface CaseReport {
  name: string
  pass: boolean
  checks: CheckResult[]
  text: string
  toolCalls: CaseToolCall[]
  state: TurnState
  error: string | null
  steps: number
  usage: Required<Usage>
  costUsd: number
  durationMs: number
}

export interface EvalReport {
  /** True when each check of each case passed. */
  pass: boolean
  total: number
  passed: number
  failed: number
  cases: CaseReport[]
  usage: Required<Usage>
  costUsd: number
  /** The cost of the checks that ask a model (the judge), apart from the cost of the cases. */
  judgeCostUsd: number
  /** The sum of the time of the cases. */
  durationMs: number
}

/** The agent that runs the cases: one agent, or one agent for each case. */
export interface AgentTarget {
  agent: Agent | ((evalCase: EvalCase) => Agent)
}

/** A LoopAgent on a provider runs the cases. */
export interface ProviderTarget {
  provider: Provider
  model: string
  /** More settings of the LoopAgent: tools, instructions, price, budgets. */
  config?: Omit<Partial<LoopAgentConfig>, 'provider' | 'model'>
}

export type EvalOptions = (AgentTarget | ProviderTarget) & {
  cases: readonly EvalCase[]
  /** Stops the run. The case that runs is cancelled; the next cases do not run. */
  signal?: AbortSignal
  /** The clock of the durations, in milliseconds. Default: `performance.now`. */
  now?: () => number
}

const emptyUsage = (): Required<Usage> => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

function emptyResult(error: string): TurnResult {
  return {
    state: 'error',
    finishReason: 'error',
    error,
    messages: [],
    usage: emptyUsage(),
    costUsd: 0,
    steps: 0,
    summary: null,
  }
}

function agentOf(options: EvalOptions, evalCase: EvalCase): Agent {
  if ('agent' in options)
    return typeof options.agent === 'function' ? options.agent(evalCase) : options.agent
  return new LoopAgent({
    name: 'eval',
    ...options.config,
    provider: options.provider,
    model: options.model,
  })
}

function historyOf(input: EvalCase['input']): ProviderMessage[] {
  return typeof input === 'string'
    ? [{ role: 'user', content: [{ type: 'text', text: input }] }]
    : [...input]
}

interface Seen {
  events: AgentEvent[]
  toolCalls: CaseToolCall[]
  text: string
  result: TurnResult | null
}

function note(seen: Seen, event: AgentEvent): void {
  seen.events.push(event)
  if (event.type === 'text-delta') seen.text += event.text
  else if (event.type === 'tool-call')
    seen.toolCalls.push({ id: event.toolCall, name: event.name, arguments: event.arguments })
  else if (event.type === 'done') seen.result = event.result
}

async function collect(
  options: EvalOptions,
  evalCase: EvalCase,
  index: number,
  seen: Seen,
): Promise<void> {
  const agent = agentOf(options, evalCase)
  const run = agent.run(
    { turnId: `eval-${index + 1}`, history: historyOf(evalCase.input) },
    {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(evalCase.approve === undefined ? {} : { approve: evalCase.approve }),
    },
  )
  for await (const event of run) note(seen, event)
}

/** Runs one case and gives what it did. An agent that throws gives a failed result. */
async function runCase(
  options: EvalOptions,
  evalCase: EvalCase,
  index: number,
  now: () => number,
): Promise<CaseRun> {
  const start = now()
  const seen: Seen = { events: [], toolCalls: [], text: '', result: null }
  try {
    await collect(options, evalCase, index, seen)
  } catch (error) {
    seen.result = emptyResult(error instanceof Error ? error.message : String(error))
  }
  return {
    case: evalCase,
    text: seen.text,
    toolCalls: seen.toolCalls,
    events: seen.events,
    result: seen.result ?? emptyResult('The agent gave no done event.'),
    durationMs: now() - start,
  }
}

function addUsage(total: Required<Usage>, usage: Usage): void {
  total.inputTokens += usage.inputTokens
  total.outputTokens += usage.outputTokens
  total.cacheReadTokens += usage.cacheReadTokens ?? 0
  total.cacheWriteTokens += usage.cacheWriteTokens ?? 0
}

/** The outcome of a check. A check that throws fails, so the report keeps the other results. */
async function outcomeOf(check: Check, run: CaseRun): Promise<CheckOutcome> {
  try {
    return await check.test(run)
  } catch (error) {
    return `The check threw an error: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function runChecks(
  evalCase: EvalCase,
  run: CaseRun,
): Promise<{ checks: CheckResult[]; judgeCostUsd: number }> {
  const checks: CheckResult[] = []
  let judgeCostUsd = 0
  for (const check of evalCase.checks) {
    const outcome = await outcomeOf(check, run)
    if (outcome === true) checks.push({ name: check.name, pass: true, message: '' })
    else if (typeof outcome === 'string')
      checks.push({ name: check.name, pass: false, message: outcome })
    else {
      judgeCostUsd += outcome.costUsd
      checks.push({ name: check.name, ...outcome })
    }
  }
  return { checks, judgeCostUsd }
}

function caseReport(evalCase: EvalCase, run: CaseRun, checks: CheckResult[]): CaseReport {
  const usage = emptyUsage()
  addUsage(usage, run.result.usage)
  return {
    name: evalCase.name,
    pass: run.result.error === null && checks.every(result => result.pass),
    checks,
    text: run.text,
    toolCalls: run.toolCalls,
    state: run.result.state,
    error: run.result.error,
    steps: run.result.steps,
    usage,
    costUsd: run.result.costUsd,
    durationMs: run.durationMs,
  }
}

/** Runs each case in order, and gives the report. */
export async function runEvals(options: EvalOptions): Promise<EvalReport> {
  const now = options.now ?? (() => performance.now())
  const cases: CaseReport[] = []
  const usage = emptyUsage()
  let costUsd = 0
  let judgeCostUsd = 0
  let durationMs = 0
  for (const [index, evalCase] of options.cases.entries()) {
    if (options.signal?.aborted) break
    const run = await runCase(options, evalCase, index, now)
    const { checks, judgeCostUsd: judged } = await runChecks(evalCase, run)
    judgeCostUsd += judged
    addUsage(usage, run.result.usage)
    costUsd += run.result.costUsd
    durationMs += run.durationMs
    cases.push(caseReport(evalCase, run, checks))
  }
  const passed = cases.filter(result => result.pass).length
  return {
    pass: passed === cases.length && cases.length === options.cases.length,
    total: cases.length,
    passed,
    failed: cases.length - passed,
    cases,
    usage,
    costUsd,
    judgeCostUsd,
    durationMs,
  }
}

const usd = (value: number) => `${value.toFixed(6)} USD`
const ms = (value: number) => `${Math.round(value)} ms`
const tokens = (usage: Usage) => `${usage.inputTokens} in / ${usage.outputTokens} out tokens`

/** The report as text: one line for each case, the failed checks, and the totals. */
export function formatReport(report: EvalReport): string {
  const lines: string[] = []
  for (const result of report.cases) {
    const count = `${result.checks.length} ${result.checks.length === 1 ? 'check' : 'checks'}`
    lines.push(
      `${result.pass ? 'PASS' : 'FAIL'} ${result.name} (${count}, ${tokens(result.usage)}, ${usd(result.costUsd)}, ${ms(result.durationMs)})`,
    )
    if (result.error !== null) lines.push(`  - error: ${result.error}`)
    for (const check of result.checks)
      if (!check.pass) lines.push(`  - ${check.name}: ${check.message}`)
  }
  lines.push(
    '',
    `${report.passed} of ${report.total} cases passed. ${tokens(report.usage)}, ${usd(report.costUsd)}, ${ms(report.durationMs)}.`,
  )
  return lines.join('\n')
}

// The parts of a tool call that the turn runner and AgentTurn share: the approval policy, the
// question to a person, the result for the model and the waits that end on an abort.
import type {
  ContentPart,
  JsonObject,
  ToolCallEventName,
  TurnEventName,
  Usage,
} from '@foreman-ts/protocol'
import type { ToolCallMachine } from '@foreman-ts/machines'
import type { TokenUsage } from './budget'
import type {
  AgentEvent,
  ApprovalRequest,
  Approver,
  MachineUpdate,
  TurnInput,
  TurnResult,
} from './runner'
import type { ToolCallRequest, ToolOutcome, ToolRouter } from './tools'

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

export function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** Waits for the promise, or rejects when the signal aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Aborts the controller when the signal aborts. */
export function followSignal(controller: AbortController, signal: AbortSignal | undefined): void {
  if (signal?.aborted) controller.abort(signal.reason)
  else signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
}

/** The result of a turn that did nothing yet. */
export const newResult = (input: TurnInput, steps: number): TurnResult => ({
  state: 'pending',
  finishReason: null,
  error: null,
  messages: [],
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  costUsd: 0,
  steps,
  summary: input.summary ?? null,
})

/** The totals of a turn with the usage of one more request. */
export const addTotals = (total: Usage, usage: TokenUsage): Usage => ({
  inputTokens: total.inputTokens + usage.inputTokens,
  outputTokens: total.outputTokens + usage.outputTokens,
  cacheReadTokens: total.cacheReadTokens + (usage.cacheReadTokens ?? 0),
  cacheWriteTokens: total.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
})

/** One call of a turn and what happened to it. */
export interface CallState {
  request: ToolCallRequest
  machine: ToolCallMachine
  outcome: ToolOutcome | null
}

/** The part of a turn that decides its calls. */
export interface CallGate {
  turnId: string
  router: ToolRouter
  approve: Approver | undefined
  signal: AbortSignal
  turnEvent(event: TurnEventName, ...args: string[]): MachineUpdate
  callEvent(call: CallState, event: ToolCallEventName, ...args: string[]): MachineUpdate
}

/** The tool result of an outcome, for the model. */
export function resultPart(id: string, outcome: ToolOutcome): ContentPart {
  return outcome.ok
    ? { type: 'tool-result', id, result: outcome.text }
    : { type: 'tool-result', id, result: outcome.error, isError: true }
}

/** A reason for the `deny` event: a name of 1 to 256 characters. */
const reasonName = (reason: string | undefined) => reason?.trim().slice(0, 256) || 'user'

function deny(gate: CallGate, call: CallState, reason: string, error: string): AgentEvent {
  call.outcome = { ok: false, error }
  return gate.callEvent(call, 'deny', reason)
}

function approvalOf(turnId: string, request: ToolCallRequest, rule?: number): ApprovalRequest {
  const args: JsonObject = request.arguments
  return { turnId, toolCall: request.id, name: request.name, arguments: args, rule: rule ?? null }
}

/** A person decides the call: `requestApproval`, then `approve` or `deny`. */
export async function* askPerson(
  gate: CallGate,
  call: CallState,
  rule: number | undefined,
): AsyncGenerator<AgentEvent> {
  const { approve, signal } = gate
  if (!approve) {
    yield deny(gate, call, 'no-approver', 'This call needs an approval, and nobody can approve it.')
    return
  }
  const approval = approvalOf(gate.turnId, call.request, rule)
  yield gate.callEvent(call, 'requestApproval')
  yield gate.turnEvent('requestHuman', 'approval')
  yield { type: 'approval', request: approval }
  const answer = await untilAborted(approve(approval, signal), signal)
  yield gate.turnEvent('answerHuman')
  if (answer.approved) {
    yield gate.callEvent(call, 'approve')
    return
  }
  const reason = reasonName(answer.reason)
  yield deny(gate, call, reason, `The user denied this call (${reason}).`)
}

/** Applies the approval policy: `run`, `deny`, or a person decides. */
export async function* decideCall(gate: CallGate, call: CallState): AsyncGenerator<AgentEvent> {
  const { request } = call
  const invalid = gate.router.check(request)
  if (invalid !== null) {
    call.outcome = { ok: false, error: invalid }
    yield gate.callEvent(call, 'run')
    return
  }
  const { policy, rule } = gate.router.approval(request.name, request.arguments)
  if (policy === 'auto') yield gate.callEvent(call, 'run')
  else if (policy === 'deny') yield deny(gate, call, 'policy', 'The policy denies this call.')
  else yield* askPerson(gate, call, rule)
}

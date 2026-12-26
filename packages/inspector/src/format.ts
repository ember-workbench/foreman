// The text formats of the inspector: durations, clock times, the cache hit rate, the totals of
// the usage and a short text for each session event.
import type { SessionEvent, Usage } from '@foreman-ts/protocol'

/** A duration: milliseconds below one second, seconds below one minute, then minutes. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return 'Not known'
  // The round value decides the unit: 59.96 s is `1 min 0 s`, not `60.0 s`.
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`
  const seconds = (ms / 1000).toFixed(1)
  if (Number(seconds) < 60) return `${seconds} s`
  const total = Math.round(ms / 1000)
  return `${Math.floor(total / 60)} min ${total % 60} s`
}

/**
 * A cost in US dollars, with four decimals and no zeros at the end after the second decimal:
 * `$0.0042`, `$0.012`, `$1.50`.
 */
export function formatUsd(usd: number): string {
  // A cost above zero must not show as zero.
  if (usd > 0 && usd < 0.0001) return '<$0.0001'
  const fixed = usd.toFixed(4)
  return `$${fixed.replace(/(\.\d\d\d*?)0+$/, '$1')}`
}

/** The UTC clock time of an ISO time, with milliseconds: `09:05:03.250`. */
export function formatClock(iso: string): string {
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return iso
  return new Date(time).toISOString().slice(11, 23)
}

/**
 * The part of the input tokens that came from the prompt cache. The input tokens include the
 * cache reads and the cache writes (ADR 0015). Null when the turn has no input tokens.
 */
export function cacheHitRate(usage: Pick<Usage, 'inputTokens' | 'cacheReadTokens'>): number | null {
  if (usage.inputTokens <= 0) return null
  return usage.cacheReadTokens / usage.inputTokens
}

/** A rate as a whole percent. */
export function formatPercent(rate: number | null): string {
  return rate === null ? 'None' : `${Math.round(rate * 100)}%`
}

/** A count of tokens, with a comma for each thousand. */
export function formatCount(count: number): string {
  return count.toLocaleString('en-US')
}

/** The usage of a turn. The cache fields are optional in a provider usage. */
export interface UsageLike {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** The sum of the usage and of the cost of some turns. */
export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
}

/** Adds the usage and the cost of the turns. A turn with no usage or no cost adds zero. */
export function sumUsage(
  turns: readonly { usage: UsageLike | null; costUsd: number | null }[],
): UsageTotals {
  const totals: UsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  }
  for (const { usage, costUsd } of turns) {
    totals.costUsd += costUsd ?? 0
    if (usage === null) continue
    totals.inputTokens += usage.inputTokens
    totals.outputTokens += usage.outputTokens
    totals.cacheReadTokens += usage.cacheReadTokens ?? 0
    totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0
  }
  // Keep the sum of the costs free of float noise (0.01 + 0.002).
  totals.costUsd = Math.round(totals.costUsd * 1e9) / 1e9
  return totals
}

type ToolEvent = Extract<SessionEvent, { type: 'tool.call' | 'tool.result' | 'tool.resume' }>
type MachineEvent = Extract<SessionEvent, { type: 'machine' }>
type PresenceEvent = Extract<SessionEvent, { type: 'presence' }>

function machineSummary(event: MachineEvent): string {
  const args = event.args.map(arg => JSON.stringify(arg)).join(', ')
  return `${event.machine} ${event.id}: ${event.event}${args === '' ? '' : `(${args})`}`
}

function presenceSummary(event: PresenceEvent): string {
  const count = event.members.length
  return `${count} ${count === 1 ? 'member' : 'members'}, holder ${event.holder ?? 'none'}`
}

function toolEventSummary(event: ToolEvent): string {
  switch (event.type) {
    case 'tool.call':
      return `${event.toolCall}: ${event.name}`
    case 'tool.result':
      return `${event.toolCall}: ${event.ok ? 'ok' : event.error.message}`
    case 'tool.resume':
      return `${event.toolCall}: ${event.approved ? 'approved' : 'denied'}`
  }
}

/** A short text for an event of the events tab. */
export function eventSummary(event: SessionEvent): string {
  switch (event.type) {
    case 'token.delta':
      return `${event.turn}: ${event.text.length} characters`
    case 'machine':
      return machineSummary(event)
    case 'presence':
      return presenceSummary(event)
    case 'notification':
      return `${event.kind}: ${event.title}`
    case 'error':
      return `${event.code}: ${event.message}`
    default:
      return toolEventSummary(event)
  }
}

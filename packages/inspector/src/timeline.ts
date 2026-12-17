// The times of the turns and of the tool calls, from the `at` field of the session events
// (ADR 0061). The session keeps no event times, so the trace gives each event to a timeline.
// A timeline keeps a few times for each turn and each call, not the events, so a long stream
// of `token.delta` events does not make it large.
import type { SessionEvent } from '@foreman-ts/protocol'

/** The times of one turn, as ISO times, and the durations in milliseconds. */
export interface TurnTiming {
  /** The creation time of the turn, or the time of its first event. */
  startedAt: string | null
  /** The time of the first `token.delta` of the turn. */
  firstTokenAt: string | null
  /** The time of the `finish`, `fail` or `cancel` event of the turn machine. */
  endedAt: string | null
  /** From the start to the end. Null while the turn has no end. */
  latencyMs: number | null
  /** From the start to the first token. */
  firstTokenMs: number | null
}

/** The times of one tool call. */
export interface ToolCallTiming {
  /**
   * The time of the `run` or `approve` event (the call starts to run), or of the first event of
   * the call when it has neither.
   */
  startedAt: string | null
  /** The time of the `succeed`, `fail`, `deny` or `cancel` event. */
  endedAt: string | null
  latencyMs: number | null
}

const TURN_ENDS = new Set(['finish', 'fail', 'cancel'])
const CALL_ENDS = new Set(['succeed', 'fail', 'deny', 'cancel'])
/** The events that put a tool call in the `running` state. */
const CALL_STARTS = new Set(['run', 'approve'])

/** The milliseconds from `from` to `to`, or null when a time is missing or not valid. */
export function durationMs(from: string | null, to: string | null): number | null {
  if (from === null || to === null) return null
  const ms = Date.parse(to) - Date.parse(from)
  return Number.isNaN(ms) ? null : ms
}

/** The earlier of two ISO times. */
function earlier(a: string | null, b: string): string {
  if (a === null) return b
  return Date.parse(b) < Date.parse(a) ? b : a
}

interface TurnTimes {
  createdAt: string | null
  firstEventAt: string | null
  firstTokenAt: string | null
  endedAt: string | null
}

interface CallTimes {
  firstEventAt: string | null
  runAt: string | null
  endedAt: string | null
}

export class Timeline {
  readonly #turns = new Map<string, TurnTimes>()
  readonly #calls = new Map<string, CallTimes>()

  #turnTimes(id: string): TurnTimes {
    let times = this.#turns.get(id)
    if (times === undefined) {
      times = { createdAt: null, firstEventAt: null, firstTokenAt: null, endedAt: null }
      this.#turns.set(id, times)
    }
    return times
  }

  #callTimes(id: string): CallTimes {
    let times = this.#calls.get(id)
    if (times === undefined) {
      times = { firstEventAt: null, runAt: null, endedAt: null }
      this.#calls.set(id, times)
    }
    return times
  }

  /** Records the creation time of a turn (the `createdAt` of its resource). */
  created(turnId: string, at: string): void {
    const times = this.#turnTimes(turnId)
    times.createdAt = earlier(times.createdAt, at)
  }

  /** Records the times that an event gives. */
  add(event: SessionEvent): void {
    switch (event.type) {
      case 'token.delta': {
        const times = this.#turnEvent(event.turn, event.at)
        times.firstTokenAt ??= event.at
        return
      }
      case 'tool.call':
        this.#turnEvent(event.turn, event.at)
        this.#callEvent(event.toolCall, event.at)
        return
      case 'machine':
        this.#addMachine(event)
        return
      default:
        return
    }
  }

  #addMachine(event: Extract<SessionEvent, { type: 'machine' }>): void {
    if (event.machine === 'turn') {
      const times = this.#turnEvent(event.id, event.at)
      if (TURN_ENDS.has(event.event)) times.endedAt = event.at
    } else if (event.machine === 'tool-call') {
      const times = this.#callEvent(event.id, event.at)
      if (CALL_STARTS.has(event.event)) times.runAt ??= event.at
      if (CALL_ENDS.has(event.event)) times.endedAt = event.at
    }
  }

  #turnEvent(id: string, at: string): TurnTimes {
    const times = this.#turnTimes(id)
    times.firstEventAt ??= at
    return times
  }

  #callEvent(id: string, at: string): CallTimes {
    const times = this.#callTimes(id)
    times.firstEventAt ??= at
    return times
  }

  /** The ids of the turns that the timeline knows, in the order that it saw them. */
  turnIds(): string[] {
    return [...this.#turns.keys()]
  }

  turn(id: string): TurnTiming {
    const times = this.#turns.get(id)
    if (times === undefined) {
      return {
        startedAt: null,
        firstTokenAt: null,
        endedAt: null,
        latencyMs: null,
        firstTokenMs: null,
      }
    }
    const startedAt =
      times.firstEventAt === null ? times.createdAt : earlier(times.createdAt, times.firstEventAt)
    return {
      startedAt,
      firstTokenAt: times.firstTokenAt,
      endedAt: times.endedAt,
      latencyMs: durationMs(startedAt, times.endedAt),
      firstTokenMs: durationMs(startedAt, times.firstTokenAt),
    }
  }

  toolCall(id: string): ToolCallTiming {
    const times = this.#calls.get(id)
    const startedAt = times === undefined ? null : (times.runAt ?? times.firstEventAt)
    const endedAt = times?.endedAt ?? null
    return { startedAt, endedAt, latencyMs: durationMs(startedAt, endedAt) }
  }
}

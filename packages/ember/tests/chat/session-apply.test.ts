import { describe, expect, it } from 'vitest'
import type { MachineEvent } from '@foreman-ts/protocol'
import {
  applyApprovalFields,
  applyToolCallFields,
  applyTurnFields,
  isResource,
  noticeOf,
  related,
  restore,
  setContext,
  skillLists,
  stampCallEvent,
  stampTurnEvent,
  switchSkills,
} from '../../src/chat/session-apply.ts'
import type { ApprovalFields, ToolCallFields, TurnFields } from '../../src/chat/session-apply.ts'

const at = '2026-12-04T00:00:00.000Z'
const later = '2026-12-04T00:00:09.000Z'

/** A machine that keeps its state and its context. */
function fakeMachine(state = 'proposed') {
  const machine = {
    state: { value: state },
    context: {} as Record<string, unknown>,
    restores: 0,
    reason: null as string | null,
    snapshot: () => ({ configuration: [machine.state.value], context: machine.context }),
    restore(snapshot: { configuration: string[]; context?: Record<string, unknown> }) {
      machine.restores += 1
      machine.state.value = snapshot.configuration[0] ?? ''
      machine.context = snapshot.context ?? machine.context
      if (typeof machine.context['reason'] === 'string') machine.reason = machine.context['reason']
    },
  }
  return machine
}

const machineEvent = (event: string, time = at) =>
  ({
    v: 1,
    session: 's1',
    seq: 0,
    at: time,
    type: 'machine',
    machine: 'turn',
    id: 't1',
    event,
    args: [],
  }) as MachineEvent

const newTurn = (): TurnFields => ({
  author: 'agent',
  authorId: '',
  usage: null,
  costUsd: null,
  startedAt: null,
  endedAt: null,
})

describe('related', () => {
  it('gives the id of a to-one relationship, or null', () => {
    const resource = { relationships: { turn: { data: { id: 't1' } }, bad: { data: { id: 1 } } } }
    expect(related(resource, 'turn')).toBe('t1')
    expect(related(resource, 'bad')).toBeNull()
    expect(related(resource, 'none')).toBeNull()
    expect(related({}, 'turn')).toBeNull()
    expect(related({ relationships: { turn: { data: null } } }, 'turn')).toBeNull()
  })
})

describe('restore and setContext', () => {
  it('restores a machine only when its state is different', () => {
    const machine = fakeMachine('proposed')
    restore(machine, 'proposed')
    expect(machine.restores).toBe(0)
    restore(machine, 'running')
    expect(machine.state.value).toBe('running')
  })

  it('keeps the state and adds to the context', () => {
    const machine = fakeMachine('running')
    machine.context = { a: 1 }
    setContext(machine, { b: 2 })
    expect(machine.state.value).toBe('running')
    expect(machine.context).toEqual({ a: 1, b: 2 })
  })
})

describe('applyTurnFields', () => {
  it('sets each field that the attributes give', () => {
    const turn = newTurn()
    applyTurnFields(turn, {
      author: 'user',
      authorId: 'u1',
      usage: { inputTokens: 1 },
      costUsd: 2,
      startedAt: at,
      endedAt: later,
    })
    expect(turn).toEqual({
      author: 'user',
      authorId: 'u1',
      usage: { inputTokens: 1 },
      costUsd: 2,
      startedAt: at,
      endedAt: later,
    })
  })

  it('keeps a field that the attributes give in a wrong form', () => {
    const turn = newTurn()
    applyTurnFields(turn, {
      author: 'robot',
      authorId: 1,
      usage: 1,
      costUsd: '1',
      startedAt: 1,
      endedAt: 1,
    })
    expect(turn).toEqual(newTurn())
  })
})

describe('applyToolCallFields', () => {
  const newCall = () => {
    const machine = fakeMachine()
    const call: ToolCallFields = {
      name: '',
      arguments: {},
      result: null,
      trimmed: true,
      outputHandle: 'old',
      machine,
    }
    return { call, machine }
  }

  it('sets each field that the attributes give', () => {
    const { call, machine } = newCall()
    applyToolCallFields(call, {
      name: 'search',
      arguments: { q: 'x' },
      result: { ok: 1 },
      trimmed: true,
      outputHandle: 'h1',
      state: 'failed',
      error: 'Broken',
    })
    expect(call).toMatchObject({
      name: 'search',
      arguments: { q: 'x' },
      result: { ok: 1 },
      trimmed: true,
      outputHandle: 'h1',
    })
    expect(machine.state.value).toBe('failed')
    expect(machine.reason).toBe('Broken')
  })

  it('resets the flags and keeps the other fields when the attributes have none', () => {
    const { call, machine } = newCall()
    applyToolCallFields(call, { name: 5, arguments: 5, error: 5 })
    expect(call).toMatchObject({ name: '', arguments: {}, result: null, trimmed: false })
    expect(call.outputHandle).toBeNull()
    expect(machine.reason).toBeNull()
  })

  it('does not set the reason again when it is the same', () => {
    const { call, machine } = newCall()
    machine.reason = 'Same'
    applyToolCallFields(call, { error: 'Same' })
    expect(machine.restores).toBe(0)
  })
})

describe('applyApprovalFields', () => {
  const newApproval = (can = true) => {
    const confirms = { count: 0 }
    const approval: ApprovalFields = {
      kind: 'approval',
      prompt: '',
      options: [],
      toolCallId: null,
      machine: {
        can: { confirm: can },
        confirm: () => {
          confirms.count += 1
        },
      },
    }
    return { approval, confirms }
  }

  it('sets each field and confirms an answered step', () => {
    const { approval, confirms } = newApproval()
    applyApprovalFields(
      approval,
      { kind: 'choice', prompt: 'Pick', options: ['a', 1, 'b'], state: 'answered' },
      'c1',
    )
    expect(approval).toMatchObject({
      kind: 'choice',
      prompt: 'Pick',
      options: ['a', 'b'],
      toolCallId: 'c1',
    })
    expect(confirms.count).toBe(1)
  })

  it('keeps the fields that are wrong, and confirms nothing that cannot confirm', () => {
    const { approval, confirms } = newApproval(false)
    applyApprovalFields(approval, { kind: 'x', prompt: 1, options: 1, state: 'answered' }, null)
    expect(approval).toMatchObject({ kind: 'approval', prompt: '', options: [], toolCallId: null })
    expect(confirms.count).toBe(0)
    const open = newApproval()
    applyApprovalFields(open.approval, { state: 'pending' }, null)
    expect(open.confirms.count).toBe(0)
  })
})

describe('stamp events', () => {
  it('keeps the first start of a turn, and the first end', () => {
    const turn = newTurn()
    stampTurnEvent(turn, machineEvent('stream'))
    stampTurnEvent(turn, machineEvent('finish', later))
    stampTurnEvent(turn, machineEvent('finish', '2026-12-05T00:00:00.000Z'))
    expect(turn.startedAt).toBe(at)
    expect(turn.endedAt).toBe(later)
  })

  it('sets the start of a tool call at run and approve, and keeps the first end', () => {
    const call = { startedAt: null as string | null, endedAt: null as string | null }
    stampCallEvent(call, machineEvent('requestApproval'))
    stampCallEvent(call, machineEvent('deny', later))
    expect(call).toEqual({ startedAt: at, endedAt: later })
    stampCallEvent(call, machineEvent('run', '2026-12-06T00:00:00.000Z'))
    expect(call.startedAt).toBe('2026-12-06T00:00:00.000Z')
    stampCallEvent(call, machineEvent('approve', '2026-12-07T00:00:00.000Z'))
    expect(call.startedAt).toBe('2026-12-07T00:00:00.000Z')
    stampCallEvent(call, machineEvent('succeed', '2026-12-08T00:00:00.000Z'))
    expect(call.endedAt).toBe(later)
  })
})

describe('noticeOf', () => {
  it('copies the turn and the tool call only when they are there', () => {
    const base = { v: 1, session: 's1', seq: 0, at, type: 'notification', title: 'T' } as const
    expect(noticeOf({ ...base, kind: 'run-done' })).toEqual({ kind: 'run-done', title: 'T' })
    expect(noticeOf({ ...base, kind: 'error', turn: 't1', toolCall: 'c1' })).toEqual({
      kind: 'error',
      title: 'T',
      turn: 't1',
      toolCall: 'c1',
    })
  })
})

describe('skills', () => {
  const skill = (name: string, enabled: boolean, pinned = false) => ({ name, enabled, pinned })

  it('reads the names of the two lists and drops the other values', () => {
    expect(skillLists({ enabled: ['a', 1], disabled: 'b' })).toEqual({
      enabled: ['a'],
      disabled: [],
    })
  })

  it('turns skills on and off, and keeps a pinned skill and an unlisted skill', () => {
    const skills = [skill('a', false), skill('b', true), skill('c', true, true), skill('d', true)]
    const result = switchSkills(skills, { enabled: ['a', 'c'], disabled: ['b', 'c'] })
    expect(result.map(item => item.enabled)).toEqual([true, false, true, true])
  })
})

describe('isResource', () => {
  it('needs an id and attributes', () => {
    expect(isResource({ type: 'turn', id: 'a', attributes: {} })).toBe(true)
    for (const value of [
      null,
      'x',
      [],
      {},
      { id: 'a' },
      { attributes: {} },
      { id: 1, attributes: {} },
    ])
      expect(isResource(value)).toBe(false)
    expect(isResource({ id: 'a', attributes: [] })).toBe(false)
  })
})

describe('the kind of an approval', () => {
  it('takes each kind of the protocol', () => {
    for (const kind of ['form', 'choice', 'approval'] as const) {
      const approval: ApprovalFields = {
        kind: kind === 'approval' ? 'form' : 'approval',
        prompt: '',
        options: [],
        toolCallId: null,
        machine: { can: {}, confirm: () => undefined },
      }
      applyApprovalFields(approval, { kind }, null)
      expect(approval.kind).toBe(kind)
    }
  })
})

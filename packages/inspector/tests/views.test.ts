import { describe, expect, it } from 'vitest'

// The types of the views name the trace, whose Ember decorators the plain `tsc` run of the tests
// cannot check (`tsconfig.tools.json`). So the test loads the views at run time.
interface Row {
  key: string
  machine: string
  id: string
  state: string
  detail: string
}
const path = '../src/views.ts'
const { machineViews } = (await import(path)) as { machineViews(session: object): Row[] }

/** The part of a session that the machines tab reads, with one turn. */
const sessionWith = (turn: object, fields: object = {}) => ({
  id: 's1',
  state: 'idle',
  mode: 'strict',
  holder: null,
  outbox: { state: { value: 'online' } },
  composer: { state: { value: 'compose' } },
  queued: [],
  editOf: null,
  turns: [
    {
      id: 'a1',
      state: 'done',
      humanKind: null,
      error: null,
      toolCalls: [],
      approvals: [],
      ...turn,
    },
  ],
  ...fields,
})

const rows = (session: object) =>
  machineViews(session).map(row => [row.key, row.machine, row.id, row.state, row.detail])

describe('machineViews', () => {
  it('gives the machines of the session, with the edit and the holder', () => {
    expect(rows(sessionWith({})).slice(0, 3)).toEqual([
      ['session', 'session', 's1', 'idle', 'mode strict, holder none'],
      ['outbox', 'outbox', 's1', 'online', '0 queued'],
      ['composer', 'composer', 's1', 'compose', 'None'],
    ])
    const busy = sessionWith({}, { holder: 'ana', editOf: 'u1', queued: [1, 2] })
    expect(rows(busy).map(row => row[4])).toEqual([
      'mode strict, holder ana',
      '2 queued',
      'edits u1',
      'None',
    ])
  })

  it('gives a row for the turn, each call and each approval, with the reasons', () => {
    const session = sessionWith({
      humanKind: 'approval',
      error: 'Broken.',
      toolCalls: [
        { id: 'c1', name: 'look', state: 'succeeded', reason: null },
        { id: 'c2', name: 'deploy', state: 'denied', reason: 'policy' },
      ],
      approvals: [{ id: 'p1', state: 'open', kind: 'approval' }],
    })
    expect(rows(session).slice(3)).toEqual([
      ['turn:a1', 'turn', 'a1', 'done', 'human step approval, Broken.'],
      ['tool-call:c1', 'tool-call', 'c1', 'succeeded', 'look'],
      ['tool-call:c2', 'tool-call', 'c2', 'denied', 'deploy, policy'],
      ['approval:p1', 'approval', 'p1', 'open', 'approval'],
    ])
  })
})

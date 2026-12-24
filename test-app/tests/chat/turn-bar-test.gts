import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Composer, Thread, TurnBar } from '@foreman-ts/ember'
import { ComposerHarness, ThreadHarness, TurnBarHarness } from '@foreman-ts/test-support'
import { setupSession } from './setup.ts'
import type { Setup } from './setup.ts'

module('Chat | TurnBar', function (hooks) {
  setupRenderingTest(hooks)
  let s: Setup
  hooks.beforeEach(function () {
    s = setupSession()
  })
  hooks.afterEach(function () {
    s.session.stop()
  })

  test('shows who holds the turn, and stops the agents', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    const bar = new TurnBarHarness(ember())
    await bar.state.should.equal('idle')
    await bar.holder.should.equal('Nobody holds the turn.')
    await bar.canStop.should.equal(false)
    await s.fake.session$('submit', ['planner', 'coder'])
    await bar.state.should.equal('agentTurn')
    await bar.holder.should.equal('Ada the planner holds the turn. Next: Coder.')
    await bar.canStop.should.equal(true)
    await bar.stop()
    await s.server.lastCommand.should.eql({ type: 'stop' })
    await s.fake.session$('stop')
    await bar.state.should.equal('idle')
  })

  test('stops the agent turn that runs, over the stop route', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Plan it.' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Step 1', state: 'done' })
    await s.fake.agentTurn({ id: 'a2', by: 'coder', parent: 'a1', state: 'streaming' })
    await s.fake.agentTurn({ id: 'a3', by: 'planner', parent: 'u1', state: 'pending' })
    await s.fake.session$('submit', ['coder'])
    const bar = new TurnBarHarness(ember())
    await bar.stop()
    await s.server.lastCommand.should.eql({ type: 'stop', turn: 'a2' })
  })

  test('shows the cost and the tokens of the session', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    const bar = new TurnBarHarness(ember())
    await bar.sessionCost.should.equal('')
    await s.fake.resource({
      type: 'session',
      id: 's1',
      attributes: {
        costUsd: 0.0123,
        usage: { inputTokens: 1200, outputTokens: 345, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    })
    await bar.sessionCost.should.equal('Session: $0.01, 1,200 in, 345 out')
  })

  test('shows a handoff between agents', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    await s.fake.session$('setMode', 'handoff')
    await s.fake.session$('submit', ['planner'])
    await s.fake.session$('handOff', 'critic')
    const bar = new TurnBarHarness(ember())
    await bar.state.should.equal('handoff')
    await bar.holder.should.equal('Ada the planner gives the turn to Critic.')
    await s.fake.session$('acceptHandoff')
    await bar.holder.should.equal('Critic holds the turn.')
  })

  test('regenerates the last agent turn, and moves between the branches', async function () {
    const session = s.session
    await render(
      <template>
        <Thread @session={{session}} />
        <TurnBar @session={{session}} />
      </template>,
    )
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Name a color.' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Red.' })
    const bar = new TurnBarHarness(ember())
    const thread = new ThreadHarness(ember())
    await bar.branch.should.equal('')
    await bar.canRegenerate.should.equal(true)
    await bar.regenerate()
    await s.server.lastCommand.should.eql({
      type: 'regenerate',
      turn: 'a1',
      parent: 'u1',
      agent: 'planner',
    })
    await s.fake.agentTurn({ id: 'a2', by: 'planner', parent: 'u1', text: 'Blue.' })
    await thread.bodies.should.eql(['Name a color.', 'Blue.'])
    await bar.branch.should.equal('2 of 2')
    await bar.previousBranch()
    await thread.bodies.should.eql(['Name a color.', 'Red.'])
    await bar.branch.should.equal('1 of 2')
    await bar.nextBranch()
    await thread.bodies.should.eql(['Name a color.', 'Blue.'])
  })

  test('edits the last user message, which makes a new branch', async function () {
    const session = s.session
    await render(
      <template>
        <Thread @session={{session}} />
        <TurnBar @session={{session}} />
        <Composer @session={{session}} />
      </template>,
    )
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Name a color.' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Red.' })
    const bar = new TurnBarHarness(ember())
    const composer = new ComposerHarness(ember())
    await bar.canEdit.should.equal(true)
    await bar.edit()
    await composer.state.should.equal('editing')
    await composer.value.should.equal('Name a color.')
    await composer.note.should.equal('You edit an earlier message. The answer makes a new branch.')
    await composer.write('Name a fruit.')
    await s.server.lastCommand.should.eql({
      type: 'edit',
      turn: 'u1',
      text: 'Name a fruit.',
      parent: null,
      agents: ['planner'],
      mode: 'strict',
    })
    await composer.state.should.equal('ready')
    await s.fake.userTurn({ id: 'u2', by: 'ana', text: 'Name a fruit.' })
    await new ThreadHarness(ember()).bodies.should.eql(['Name a fruit.'])
  })

  test('cancels an edit', async function () {
    const session = s.session
    await render(
      <template>
        <TurnBar @session={{session}} />
        <Composer @session={{session}} />
      </template>,
    )
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Name a color.' })
    await new TurnBarHarness(ember()).edit()
    const composer = new ComposerHarness(ember())
    await composer.cancelEdit()
    await composer.state.should.equal('ready')
    await composer.value.should.equal('')
  })

  test('gives the turn to each agent in order in the round robin mode', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    const bar = new TurnBarHarness(ember())
    await s.fake.session$('setMode', 'round-robin')
    await s.fake.session$('submit', ['planner', 'coder', 'critic'])
    await bar.holder.should.equal('Ada the planner holds the turn. Next: Coder, Critic.')
    await s.fake.session$('agentDone')
    await bar.holder.should.equal('Coder holds the turn. Next: Critic.')
    await s.fake.session$('agentDone')
    await bar.holder.should.equal('Critic holds the turn.')
    await s.fake.session$('agentDone')
    await bar.state.should.equal('idle')
    await bar.holder.should.equal('Nobody holds the turn.')
  })

  test('shows a paused and a closed session, and the user that holds the turn', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    const bar = new TurnBarHarness(ember())
    await s.fake.session$('claim', 'ana')
    await bar.holder.should.equal('Ana holds the turn.')
    await s.fake.session$('pause')
    await bar.holder.should.equal('The session is paused.')
    await s.fake.session$('close')
    await bar.holder.should.equal('The session is closed.')
  })

  test('shows an agent turn and a handoff with no name', async function () {
    const session = s.session
    await render(<template><TurnBar @session={{session}} /></template>)
    const bar = new TurnBarHarness(ember())
    for (const [state, text] of [
      ['agentTurn', 'An agent holds the turn.'],
      ['handoff', 'An agent gives the turn to another agent.'],
    ] as const) {
      await s.fake.resource({ type: 'session', id: 's1', attributes: { state } })
      await bar.holder.should.equal(text)
    }
    await s.fake.resource({ type: 'session', id: 'other', attributes: { state: 'closed' } })
    await bar.state.should.equal('handoff')
  })
})

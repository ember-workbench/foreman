import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { ember } from '@harnessed-ts/ember'
import { Chat } from '@foreman-ts/ember'
import { ChatHarness, FakeToasts, ThreadHarness, ToastsHarness } from '@foreman-ts/test-support'
import { setupSession } from './setup.ts'
import type { Setup } from './setup.ts'

/** The session that a chat shows, which can change. */
class Shown {
  @tracked session: Setup['session']

  constructor(session: Setup['session']) {
    this.session = session
  }
}

module('Chat | Chat', function (hooks) {
  setupRenderingTest(hooks)
  let s: Setup
  hooks.beforeEach(function () {
    s = setupSession()
  })
  hooks.afterEach(function () {
    s.session.stop()
  })

  test('shows the thread, the composer, the turn bar, the agents, the skills and the people', async function () {
    const session = s.session
    await render(<template><Chat @session={{session}} /></template>)
    const chat = new ChatHarness(ember())
    await chat.state.should.equal('idle')
    await chat.thread.empty.should.equal('No messages yet.')
    await chat.composer.state.should.equal('ready')
    await chat.turnBar.holder.should.equal('Nobody holds the turn.')
    await chat.agentPicker.agents.should.eql(['Planner', 'Coder', 'Critic'])
    await chat.skillsPanel.skills.should.eql(['House style', 'SQL helper', 'Ember expert'])
    await chat.presence.members.should.eql([])
  })

  test('sends a message, locks while the agent answers, then shows the answer', async function () {
    const session = s.session
    await render(<template><Chat @session={{session}} /></template>)
    const chat = new ChatHarness(ember())
    await chat.composer.write('Make a plan.')
    await s.server.lastCommand.should.include({ type: 'message', text: 'Make a plan.' })
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Make a plan.' })
    await s.fake.resource({
      type: 'turn',
      id: 'a1',
      attributes: { state: 'pending', author: 'agent', authorId: 'planner' },
      relationships: { parent: { data: { type: 'turn', id: 'u1' } } },
    })
    await s.fake.session$('submit', ['planner'])
    await chat.state.should.equal('agentTurn')
    await chat.composer.state.should.equal('locked')
    await s.fake.turn$('a1', 'stream')
    await s.fake.emit({ type: 'token.delta', turn: 'a1', message: 'a1-m', text: 'Step one.' })
    await s.fake.turn$('a1', 'finish')
    await s.fake.session$('agentDone')
    await chat.composer.state.should.equal('ready')
    await chat.thread.bodies.should.eql(['Make a plan.', 'Step one.'])
  })

  test('shows the notifications of the session as toasts', async function () {
    const session = s.session
    const toasts = new FakeToasts()
    await render(<template><Chat @session={{session}} @toasts={{toasts}} /></template>)
    await s.fake.emit({
      type: 'notification',
      kind: 'approval-needed',
      title: 'Deploy needs an answer.',
    })
    await s.fake.emit({ type: 'notification', kind: 'run-done', title: 'The plan is ready.' })
    await s.fake.emit({ type: 'notification', kind: 'error', title: 'The turn failed.' })
    await new ToastsHarness(ember(), toasts).shown.should.eql([
      { kind: 'warning', title: 'Deploy needs an answer.' },
      { kind: 'success', title: 'The plan is ready.' },
      { kind: 'error', title: 'The turn failed.' },
    ])
  })

  test('shows an error of the stream', async function () {
    const session = s.session
    await render(<template><Chat @session={{session}} /></template>)
    await s.fake.emit({ type: 'error', code: 'rate-limited', message: 'Wait 30 seconds.' })
    await new ChatHarness(ember()).streamError.should.equal('Wait 30 seconds.')
  })

  test('gives the actions block to the composer', async function () {
    const session = s.session
    await render(
      <template>
        <Chat @session={{session}}>
          <:actions><button type="button">Talk</button></:actions>
        </Chat>
      </template>,
    )
    await new ChatHarness(ember()).composer.actions.should.equal('Talk')
  })

  test('yields each part for a layout of the host', async function () {
    const session = s.session
    await render(
      <template>
        <Chat @session={{session}} as |chat|>
          <chat.Thread />
          <chat.Composer />
        </Chat>
      </template>,
    )
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    await new ThreadHarness(ember()).bodies.should.eql(['Hi'])
    const chat = new ChatHarness(ember())
    await chat.composer.state.should.equal('ready')
    await chat.turnBar.should.be.absent()
    await chat.agentPicker.should.be.absent()
  })

  test('shows a command that the server refused', async function () {
    const session = s.session
    await render(<template><Chat @session={{session}} /></template>)
    await s.fake.session$('submit', ['planner'])
    s.fake.refuseNext('The server cannot stop the turn.')
    const chat = new ChatHarness(ember())
    await chat.turnBar.stop()
    await chat.commandError.should.equal('The server cannot stop the turn.')
  })
  test('yields the errors of the session to a layout of the host', async function () {
    const session = s.session
    await render(
      <template>
        <Chat @session={{session}} as |chat|>
          <chat.TurnBar />
          <p data-test-foreman-command-error>{{chat.commandError}}</p>
          <p data-test-foreman-stream-error>{{chat.streamError.message}}</p>
        </Chat>
      </template>,
    )
    const chat = new ChatHarness(ember())
    await s.fake.emit({ type: 'error', code: 'rate-limited', message: 'Wait 30 seconds.' })
    await chat.streamError.should.equal('Wait 30 seconds.')
    await s.fake.session$('submit', ['planner'])
    s.fake.refuseNext('The server cannot stop the turn.')
    await chat.turnBar.stop()
    await chat.commandError.should.equal('The server cannot stop the turn.')
  })

  test('shows the notifications of the session that it has now', async function () {
    const state = new Shown(s.session)
    const other = setupSession()
    const toasts = new FakeToasts()
    await render(<template><Chat @session={{state.session}} @toasts={{toasts}} /></template>)
    state.session = other.session
    await settled()
    await s.fake.emit({ type: 'notification', kind: 'run-done', title: 'Old' })
    await other.fake.emit({ type: 'notification', kind: 'run-done', title: 'New' })
    await new ToastsHarness(ember(), toasts).shown.should.eql([{ kind: 'success', title: 'New' }])
    other.session.stop()
  })
})

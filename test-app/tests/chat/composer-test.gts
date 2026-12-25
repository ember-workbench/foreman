import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled, triggerEvent, waitUntil } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { ember } from '@harnessed-ts/ember'
import { Composer, MessageKeptError } from '@foreman-ts/ember'
import { ComposerHarness } from '@foreman-ts/test-support'
import { setupSession } from './setup.ts'
import type { Setup } from './setup.ts'

/** The chat that the app shows. */
class Shown {
  @tracked session: Setup['session']

  constructor(session: Setup['session']) {
    this.session = session
  }
}

const csv = (name: string) => new File(['a,b'], name, { type: 'text/csv' })

module('Chat | Composer', function (hooks) {
  setupRenderingTest(hooks)
  let s: Setup
  hooks.beforeEach(function () {
    s = setupSession()
  })
  hooks.afterEach(function () {
    s.session.stop()
  })

  test('sends a message to the selected agent, and clears the field', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.state.should.equal('ready')
    await composer.canSend.should.equal(false)
    await composer.type('Make a plan.')
    await composer.canSend.should.equal(true)
    await composer.send()
    await s.server.lastCommand.should.eql({
      type: 'message',
      text: 'Make a plan.',
      parent: null,
      agents: ['planner'],
      mode: 'strict',
      attachments: [],
    })
    await composer.value.should.equal('')
  })

  test('sends with the Enter key, after the last turn of the path', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Hello' })
    const composer = new ComposerHarness(ember())
    await composer.type('Next step?')
    await composer.pressEnter()
    await s.server.lastCommand.should.include({ type: 'message', text: 'Next step?', parent: 'a1' })
  })

  test('locks while an agent holds the turn', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    await s.fake.session$('submit', ['planner'])
    const composer = new ComposerHarness(ember())
    await composer.state.should.equal('locked')
    await composer.note.should.equal('Ada the planner holds the turn.')
    await composer.isWritable.should.equal(false)
    await composer.canSend.should.equal(false)
    await s.fake.session$('agentDone')
    await composer.state.should.equal('ready')
    await composer.isWritable.should.equal(true)
  })

  test('queues messages offline, and sends them when the connection opens', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await s.fake.online(false)
    await composer.state.should.equal('offline')
    await composer.note.should.equal('You are offline. Messages wait until the connection opens.')
    await composer.write('First')
    await composer.write('Second')
    await composer.queued.should.eql(['First', 'Second'])
    await s.server.commands.should.eql([])
    await s.fake.online(true)
    await composer.state.should.equal('ready')
    await composer.queued.should.eql([])
    await s.server.commandTypes.should.eql(['message', 'message'])
  })

  test('attaches files', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.attach(new File(['a,b'], 'data.csv', { type: 'text/csv' }))
    await composer.attachments.should.eql(['data.csv'])
    await composer.write('See the file.')
    await s.server.lastCommand.should.include({ type: 'message', text: 'See the file.' })
    await s.server.uploads.should.eql(['data.csv'])
    await composer.attachments.should.eql([])
  })

  test('keeps the attachments of a queued message, and uploads them online', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await s.fake.online(false)
    await composer.attach(new File(['a,b'], 'data.csv', { type: 'text/csv' }))
    await composer.write('See the file.')
    await composer.queued.should.eql(['See the file.'])
    await s.fake.online(true)
    await s.server.lastCommand.should.include({ type: 'message', text: 'See the file.' })
    await s.server.uploads.should.eql(['data.csv'])
  })

  test('gives a place for more actions, for example a voice button', async function () {
    const session = s.session
    await render(
      <template>
        <Composer @session={{session}}>
          <:actions><button type="button">Talk</button></:actions>
        </Composer>
      </template>,
    )
    await new ComposerHarness(ember()).actions.should.equal('Talk')
  })

  test('sends a queued message only when no agent holds the turn', async function () {
    s.session.stop()
    s = setupSession(
      {},
      {
        // The server starts an agent turn for each message, and refuses a message during it.
        respond: async (command, fake) => {
          if (command.type !== 'message') return
          if (session.agentsHoldTurn) throw new Error('An agent turn of the session runs.')
          await fake.session$('submit', ['planner'])
        },
      },
    )
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await s.fake.online(false)
    for (const text of ['First', 'Second', 'Third']) await composer.write(text)
    await s.fake.online(true)
    await s.server.commandTypes.should.eql(['message'])
    await composer.queued.should.eql(['Second', 'Third'])
    await s.fake.session$('agentDone')
    await composer.queued.should.eql(['Third'])
    await s.fake.online(false)
    await s.fake.session$('agentDone')
    await composer.queued.should.eql(['Third'])
    await s.fake.online(true)
    await composer.queued.should.eql([])
    await s.server.lastCommand.should.include({ type: 'message', text: 'Third' })
    await s.server.commandTypes.should.eql(['message', 'message', 'message'])
  })

  test('keeps a queued message that the server refuses, and sends it again later', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await s.fake.online(false)
    for (const text of ['First', 'Second']) await composer.write(text)
    s.fake.refuseNext('An agent turn of the session runs.')
    await s.fake.online(true)
    await composer.queued.should.eql(['First', 'Second'])
    await s.fake.session$('submit', ['planner'])
    await s.fake.session$('agentDone')
    await composer.queued.should.eql([])
    await s.server.lastCommand.should.include({ text: 'Second' })
    await s.server.commandTypes.should.eql(['message', 'message', 'message'])
  })

  test('gives back the text and the files of a message that the server refuses', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.attach(new File(['a,b'], 'data.csv', { type: 'text/csv' }))
    s.fake.refuseNext('The session is busy.')
    await composer.write('See the file.')
    await composer.value.should.equal('See the file.')
    await composer.attachments.should.eql(['data.csv'])
    await composer.send()
    await composer.value.should.equal('')
    await composer.attachments.should.eql([])
    await s.server.uploads.should.eql(['data.csv'])
  })

  test('does not send a message again when the session has it already', async function () {
    s.session.stop()
    s = setupSession(
      {},
      {
        // The server keeps each message, and refuses the agent turn after it.
        respond: command =>
          command.type === 'message'
            ? Promise.reject(new MessageKeptError('The budget of the session is spent.'))
            : undefined,
      },
    )
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.write('First')
    await composer.value.should.equal('')
    await s.fake.online(false)
    await composer.write('Second')
    await s.fake.online(true)
    await composer.queued.should.eql([])
    await s.fake.session$('setMode', ['round-robin'])
    await s.server.commandTypes.should.eql(['message', 'message'])
  })

  test('keeps the files that the user attached while a message was refused', async function () {
    let refuse = () => {}
    s.session.stop()
    s = setupSession(
      {},
      { respond: () => new Promise((_, reject) => (refuse = () => reject(new Error('No.')))) },
    )
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.attach(new File(['a'], 'first.csv', { type: 'text/csv' }))
    await composer.write('First')
    await composer.attach(new File(['b'], 'second.csv', { type: 'text/csv' }))
    refuse()
    await waitUntil(() => session.commandError !== null)
    await composer.value.should.equal('First')
    await composer.attachments.should.eql(['first.csv', 'second.csv'])
  })

  test('keeps the files of each chat when the app shows a different chat', async function () {
    let refuse = () => {}
    s.session.stop()
    s = setupSession(
      {},
      { respond: () => new Promise((_, reject) => (refuse = () => reject(new Error('No.')))) },
    )
    const first = s.session
    const other = setupSession({ id: 's2' }, { session: 's2' })
    const shown = new Shown(first)
    await render(<template><Composer @session={{shown.session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.attach(csv('sent.csv'))
    await composer.write('First')
    await composer.attach(csv('next.csv'))
    shown.session = other.session
    await settled()
    await composer.attachments.should.eql([])
    // The server refuses the message of the first chat while the second one shows.
    refuse()
    await waitUntil(() => first.commandError !== null)
    await settled()
    await composer.attachments.should.eql([])
    await composer.attach(csv('other.csv'))
    await composer.write('Hi')
    await other.server.uploads.should.eql(['other.csv'])
    shown.session = first
    await settled()
    await composer.value.should.equal('First')
    await composer.attachments.should.eql(['sent.csv', 'next.csv'])
    other.session.stop()
  })

  test('does not send with an Enter that ends a word of an input method', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.type('会議')
    const field = '[data-test-foreman-composer] textarea'
    await triggerEvent(field, 'keydown', { key: 'Enter', isComposing: true })
    // Safari ends the word before this event, and gives it the key code of an input method.
    await triggerEvent(field, 'keydown', { key: 'Enter', keyCode: 229 })
    await s.server.commandTypes.should.eql([])
    await composer.value.should.equal('会議')
    await composer.pressEnter()
    await s.server.lastCommand.should.include({ type: 'message', text: '会議' })
  })

  test('stays in the edit mode when the server refuses the edit', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    session.edit(session.turns[0]!)
    const composer = new ComposerHarness(ember())
    s.fake.refuseNext('The session is busy.')
    await composer.write('Hello')
    await composer.state.should.equal('editing')
    await composer.value.should.equal('Hello')
    await composer.send()
    await composer.state.should.equal('ready')
    await s.server.lastCommand.should.include({ type: 'edit', turn: 'u1', text: 'Hello' })
  })

  test('does not put a new text away when an earlier message is refused', async function () {
    let refuse = () => {}
    s.session.stop()
    s = setupSession(
      {},
      { respond: () => new Promise((_, reject) => (refuse = () => reject(new Error('No.')))) },
    )
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.write('First')
    await composer.type('Second')
    refuse()
    await waitUntil(() => session.commandError !== null)
    await composer.value.should.equal('Second')
  })

  test('cannot send in a paused session, or edit while an agent holds the turn', async function () {
    const session = s.session
    await render(<template><Composer @session={{session}} /></template>)
    const composer = new ComposerHarness(ember())
    await composer.type('Hi')
    await s.fake.session$('pause')
    await composer.canSend.should.equal(false)
    await composer.pressEnter()
    await s.server.commandTypes.should.eql([])
    await s.fake.session$('resume')
    await composer.canSend.should.equal(true)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    session.edit(session.turns[0]!)
    await s.fake.session$('submit', ['planner'])
    await composer.state.should.equal('editing')
    await composer.canSend.should.equal(false)
  })
})

import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Thread } from '@foreman-ts/ember'
import { ThreadHarness } from '@foreman-ts/test-support'
import { setupSession } from './setup.ts'
import type { Setup } from './setup.ts'

module('Chat | Thread', function (hooks) {
  setupRenderingTest(hooks)
  let s: Setup
  hooks.beforeEach(function () {
    s = setupSession()
  })
  hooks.afterEach(function () {
    s.session.stop()
  })

  test('shows a note when the session has no turn', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    const thread = new ThreadHarness(ember())
    await thread.state.should.equal('idle')
    await thread.turnCount.should.equal(0)
    await thread.empty.should.equal('No messages yet.')
  })

  test('shows the turns of the store feed, with the author and the persona', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Make a plan.' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Here is the plan.' })
    const thread = new ThreadHarness(ember())
    await thread.turnCount.should.equal(2)
    await thread.authors.should.eql(['Ana', 'Ada the planner'])
    await thread.bodies.should.eql(['Make a plan.', 'Here is the plan.'])
    await thread.turns.nth(0).authorKind.should.equal('user')
    await thread.turns.nth(1).authorKind.should.equal('agent')
    await thread.turns.nth(1).accent.should.equal('rgb(37, 99, 235)')
    await thread.turns.nth(1).state.should.equal('done')
  })

  test('streams the text of an agent turn, and shows the state of the turn machine', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hello' })
    await s.fake.agentTurn({ id: 'a1', by: 'coder', parent: 'u1', state: 'pending' })
    const turn = new ThreadHarness(ember()).turns.nth(1)
    await turn.state.should.equal('pending')
    await turn.status.should.equal('Waiting')
    await s.fake.session$('submit', ['coder'])
    await s.fake.turn$('a1', 'stream')
    await s.fake.emit({ type: 'token.delta', turn: 'a1', message: 'a1-m', text: 'Hi ' })
    await turn.state.should.equal('streaming')
    await turn.status.should.equal('Writing')
    await turn.body.should.equal('Hi')
    await s.fake.emit({ type: 'token.delta', turn: 'a1', message: 'a1-m', text: 'there.' })
    await turn.body.should.equal('Hi there.')
    await s.fake.turn$('a1', 'finish')
    await turn.state.should.equal('done')
    await turn.status.should.equal('Done')
  })

  test('renders text as Marquetry markdown', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({
      id: 'a1',
      by: 'coder',
      text: '# Plan\n\nUse **Ember** and [Joinery](https://joegaudet.com).\n\n- one\n- two\n\n```ts\nlet x = 1\n```\n',
    })
    const markdown = new ThreadHarness(ember()).turns.nth(0).markdown
    // The list items have their own paragraph blocks.
    await markdown.blocks.should.eql([
      'heading',
      'paragraph',
      'list',
      'paragraph',
      'paragraph',
      'code',
    ])
    await markdown.strong.should.eql(['Ember'])
    await markdown.links.should.eql(['Joinery'])
    await markdown.code.should.eql(['let x = 1'])
  })

  test('renders a gen-UI part with the Marquetry renderer', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({
      id: 'a1',
      by: 'coder',
      text: 'The result:',
      parts: [
        {
          type: 'ui',
          spec: {
            root: 'main',
            elements: { main: { type: 'Badge', props: { text: 'Ready' } } },
          },
        },
      ],
    })
    const turn = new ThreadHarness(ember()).turns.nth(0)
    await turn.uiParts.should.equal(1)
    await turn.body.should.include('Ready')
  })

  test('shows a thinking part collapsed, with a toggle', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({
      id: 'a1',
      by: 'coder',
      text: 'Use a map.',
      parts: [{ type: 'thinking', text: 'The keys are strings.', signature: 'sig' }],
    })
    const turn = new ThreadHarness(ember()).turns.nth(0)
    await turn.thinking.should.eql(['The keys are strings.'])
    await turn.thinkingOpen.should.equal(false)
    await turn.toggleThinking()
    await turn.thinkingOpen.should.equal(true)
  })

  test('shows a tool-result part that has no tool call in the turn', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({
      id: 'a1',
      by: 'coder',
      parts: [
        { type: 'tool-result', toolCall: 'c1', result: { celsius: 4 }, error: null },
        { type: 'tool-result', toolCall: 'c2', error: 'No city.' },
      ],
    })
    const turn = new ThreadHarness(ember()).turns.nth(0)
    await turn.toolResults.should.eql(['{\n  "celsius": 4\n}', 'No city.'])
  })

  test('shows the failure, the cost and the tokens of a turn', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({ id: 'a1', by: 'coder', state: 'pending', costUsd: 0.0042 })
    await s.fake.turn$('a1', 'fail', 'The budget is exceeded: maxSteps.')
    const turn = new ThreadHarness(ember()).turns.nth(0)
    await turn.state.should.equal('error')
    await turn.status.should.equal('Failed')
    await turn.error.should.equal('The budget is exceeded: maxSteps.')
    await turn.cost.should.equal('$0.0042, 0 in, 0 out')
  })

  test('renders again when a tool-call resource changes only the reason (context only)', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({ id: 'a1', by: 'coder', state: 'awaitingTool' })
    const call = (error: string | null) => ({
      type: 'tool-call',
      id: 'c1',
      attributes: { name: 'search', arguments: {}, state: 'failed', error },
      relationships: { turn: { data: { type: 'turn', id: 'a1' } } },
    })
    await s.fake.resource(call('The first reason.'))
    const tool = new ThreadHarness(ember()).turns.nth(0).toolCalls.nth(0)
    await tool.reason.should.equal('The first reason.')
    await s.fake.resource(call('The second reason.'))
    await tool.reason.should.equal('The second reason.')
  })

  test('refuses an event that is not valid, and shows nothing of it', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.emitRaw({ v: 1, session: 's1', seq: 0, at: 'x', type: 'token.delta' })
    await s.fake.emitRaw(
      '{"v":1,"session":"other","seq":1,"at":"x","type":"error","code":"c","message":"m"}',
    )
    await new ThreadHarness(ember()).turnCount.should.equal(0)
  })

  test('loads the history from a JSON:API document', async function () {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    session.load({
      data: [
        {
          type: 'turn',
          id: 'u1',
          attributes: { state: 'done', author: 'user', authorId: 'ana' },
          relationships: {
            session: { data: { type: 'session', id: 's1' } },
            parent: { data: null },
          },
        },
        {
          type: 'turn',
          id: 'a1',
          attributes: { state: 'cancelled', author: 'agent', authorId: 'coder' },
          relationships: { parent: { data: { type: 'turn', id: 'u1' } } },
        },
      ],
      included: [
        {
          type: 'message',
          id: 'm1',
          attributes: { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
          relationships: { turn: { data: { type: 'turn', id: 'u1' } } },
        },
        {
          type: 'message',
          id: 'm2',
          attributes: { role: 'assistant', parts: [{ type: 'text', text: 'Hel' }] },
          relationships: { turn: { data: { type: 'turn', id: 'a1' } } },
        },
      ],
    })
    await settled()
    const thread = new ThreadHarness(ember())
    await thread.bodies.should.eql(['Hi', 'Hel'])
    await thread.turns.nth(1).state.should.equal('cancelled')
    await thread.turns.nth(1).status.should.equal('Stopped')
  })

  test('keeps an open thinking part and the text elements while more text streams', async function (assert) {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.agentTurn({
      id: 'a1',
      by: 'coder',
      state: 'streaming',
      parts: [
        { type: 'thinking', text: 'The keys are strings.' },
        { type: 'text', text: '- one\n- two **bold**\n\n| a |\n| - |\n| b |\n\nThe answer' },
      ],
    })
    const turn = new ThreadHarness(ember()).turns.nth(0)
    await turn.toggleThinking()
    const elements = () => [...document.querySelectorAll('.foreman-turn-body *')]
    const before = elements()
    await s.fake.emit({ type: 'token.delta', turn: 'a1', message: 'a1-m', text: ' is 4.' })
    await turn.body.should.include('The answer is 4.')
    await turn.thinkingOpen.should.equal(true)
    assert.deepEqual(
      elements()
        .map((element, i) => element === before[i])
        .filter(same => !same),
      [],
    )
  })

  test('runs a tool of the host, and no property of an object', async function () {
    s.session.stop()
    s = setupSession({ tools: { clock: () => 'noon' } })
    for (const [toolCall, name] of [
      ['c1', 'toString'],
      ['c2', 'clock'],
    ] as const)
      await s.fake.emit({ type: 'tool.call', toolCall, turn: 'a1', name, arguments: {} })
    await settled()
    await s.server.commandTypes.should.eql(['tool-result'])
    await s.server.lastCommand.should.eql({
      type: 'tool-result',
      toolCall: 'c2',
      ok: true,
      result: 'noon',
    })
  })

  test('puts the turns of the user and of the agents on their own side', async function (assert) {
    const session = s.session
    await render(<template><Thread @session={{session}} /></template>)
    await s.fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    await s.fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Hello' })
    const sides = [...document.querySelectorAll('.foreman-turn')].map(turn => [
      turn.classList.contains('foreman-turn-user'),
      turn.classList.contains('foreman-turn-agent'),
      turn.querySelector('[data-align]')?.getAttribute('data-align'),
    ])
    assert.deepEqual(sides, [
      [true, false, 'end'],
      [false, true, 'start'],
    ])
  })
})

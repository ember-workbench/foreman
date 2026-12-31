// The samples of testing/index.md, run as tests (ADR 0181).
import { module, test } from 'qunit'
import '@harnessed-ts/should/register'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Chat, ChatSession } from '@foreman-ts/ember'
import { ChatHarness, ConnectionHarness, FakeChatConnection } from '@foreman-ts/test-support'
import { FakeProvider } from '@foreman-ts/test-support'
import { LoopAgent } from '@foreman-ts/core'
import type { Tool } from '@foreman-ts/core'
import { ScriptedAgent } from '@foreman-ts/core/contract'
import { ReplayProvider, parseRecording } from '@foreman-ts/evals'
import { agentContract } from '@foreman-ts/core/contract'
import { contractScript } from '@foreman-ts/core/contract'
import type { ContractContext, ContractScenario } from '@foreman-ts/core/contract'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { passes, turnOf, value } from 'docs-app/tests/helpers/values'

const user = { id: 'ana', name: 'Ana' }
const agents = [{ id: 'planner', name: 'Planner' }]

/** The agent of each scenario of the contract: the reference `ScriptedAgent`. */
const makeAgent = (scenario: ContractScenario) =>
  new ScriptedAgent('contract', [contractScript(scenario)])

module('Guide | testing', function (hooks) {
  setupRenderingTest(hooks)

  test('the matchers check a chat', async function () {
    const fake = new FakeChatConnection({ session: 's1', settle: settled })
    const session = new ChatSession({ id: 's1', user, connection: fake, agents }).start()
    await render(<template><Chat @session={{session}} /></template>)

    const chat = new ChatHarness(ember())
    await chat.composer.write('Make a plan.')
    await fake.userTurn({ id: 'u1', by: 'ana', text: 'Make a plan.' })
    await fake.agentTurn({ id: 'a1', by: 'planner', parent: 'u1', text: 'Step one.' })
    await fake.session$('submit', ['planner'])
    await fake.resource({
      type: 'tool-call',
      id: 'c1',
      attributes: { name: 'search', arguments: { q: 'plans' }, state: 'running' },
      relationships: { turn: { data: { type: 'turn', id: 'a1' } } },
    })
    await chat.state.should.equal('agentTurn')
    await chat.composer.state.should.equal('locked')
    await chat.thread.bodies.should.eql(['Make a plan.', 'Step one.'])
    await chat.thread.turns.nth(1).toolCalls.name.should.equal('search')
  })

  test('a fake server sends events and reads the commands', async function () {
    const fake = new FakeChatConnection({ session: 's1', settle: settled })
    const session = new ChatSession({ id: 's1', user, connection: fake, agents }).start()
    await render(<template><Chat @session={{session}} /></template>)

    await fake.userTurn({ id: 'u1', by: 'ana', text: 'Hi' })
    await fake.answer({ id: 'a1', by: 'planner', parent: 'u1', text: 'Hello.' })
    await fake.turn$('a1', 'requestHuman', 'approval')
    await new ChatHarness(ember()).thread.bodies.should.eql(['Hi', 'Hello.'])
    await new ChatHarness(ember()).composer.write('Thanks.')
    await new ConnectionHarness(ember(), fake).commandTypes.should.eql(['message'])
  })

  test('a fake provider plays a script under a loop agent', async function () {
    const tools: Tool[] = [
      {
        name: 'search',
        description: 'Finds a place.',
        inputSchema: { type: 'object' },
        approval: 'auto',
        run: () => ({ celsius: 4 }),
      },
    ]
    const provider = new FakeProvider([
      FakeProvider.toolCall('search', { q: 'Halifax' }),
      FakeProvider.text('It is 4 degrees in Halifax.'),
    ])
    const agent = new LoopAgent({ name: 'helper', provider, model: 'test', tools })
    const turn = turnOf(agent.run({ turnId: 't1', history: [] }))
    await turn.toolCalls.should.eql(['search'])
    await turn.text.should.equal('It is 4 degrees in Halifax.')
  })

  test('a scripted agent plays its steps', async function () {
    const agent = new ScriptedAgent('planner', [
      [{ text: 'Step one.' }, { usage: { inputTokens: 10, outputTokens: 3 } }],
    ])
    const turn = turnOf(agent.run({ turnId: 't1', history: [] }))
    await turn.text.should.equal('Step one.')
    await turn.state.should.equal('done')
  })

  test('a replay provider plays a recording', async function () {
    const text = JSON.stringify({
      format: 'foreman-recording',
      version: 1,
      name: 'hello',
      recordedAt: '2026-12-04T10:00:00.000Z',
      exchanges: [],
      events: [],
    })
    const provider = new ReplayProvider(parseRecording(text), { match: 'request' })
    await value(() => provider.name).read.should.equal('replay')
  })
})

module('Guide | testing | the agent contract', function () {
  const it = (name: string, run: () => Promise<void>) => test(name, () => passes(run))
  const create = (context: ContractContext) => makeAgent(context.scenario)
  for (const c of agentContract({ create })) it(c.name, c.run)
})

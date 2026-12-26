// A render test of a ChatSession on a real ForemanFeed. The connection sends a message to a fake
// JSON:API: a user turn, its message and an agent turn. The feed of the server then gives the
// same resources again. The thread shows the user turn and the agent turn one time each.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { ChatSession, ForemanFeed, Thread } from '@foreman-ts/ember'
import type { FeedOp, SyncClientLike } from '@foreman-ts/ember'
import { ThreadHarness } from '@foreman-ts/test-support'
import { AGENTS } from './setup.ts'

/** A SyncClient that is open, and that does nothing else. */
const client: SyncClientLike = {
  state: { online: true, connection: 'open' },
  onChange: () => () => undefined,
  subscribe: () => () => undefined,
  write: () => Promise.resolve('w1'),
}

/**
 * A fetch like the JSON:API of the server: it gives back the resource of each POST with an id.
 * A user turn is `done`, and an agent turn is `pending`.
 */
function echoFetch() {
  let n = 0
  return (_url: string, init: RequestInit = {}): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { data: Record<string, unknown> }
    n += 1
    const type = String(body.data['type'])
    const attributes = { ...(body.data['attributes'] as Record<string, unknown>) }
    if (type === 'turn') attributes['state'] = attributes['author'] === 'user' ? 'done' : 'pending'
    const data = { ...body.data, id: `${type}-${n}`, attributes }
    return Promise.resolve(new Response(JSON.stringify({ data }), { status: 201 }))
  }
}

const upsert = (data: unknown): FeedOp => ({ op: 'upsert', document: { data } })

/** The resources that the server publishes to the feed of the session `s1`. */
const PUBLISHED = [
  {
    type: 'turn',
    id: 'turn-1',
    attributes: { author: 'user', authorId: 'ana', state: 'done' },
    relationships: { session: { data: { type: 'session', id: 's1' } }, parent: { data: null } },
  },
  {
    type: 'message',
    id: 'message-2',
    attributes: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
    relationships: { turn: { data: { type: 'turn', id: 'turn-1' } } },
  },
  {
    type: 'turn',
    id: 'turn-3',
    attributes: { author: 'agent', authorId: 'planner', state: 'pending' },
    relationships: {
      session: { data: { type: 'session', id: 's1' } },
      parent: { data: { type: 'turn', id: 'turn-1' } },
    },
  },
]

module('Chat | ForemanFeed', function (hooks) {
  setupRenderingTest(hooks)
  let session: ChatSession
  let feed: ForemanFeed
  hooks.beforeEach(function () {
    feed = new ForemanFeed()
    session = new ChatSession({
      id: 's1',
      user: { id: 'ana', name: 'Ana' },
      connection: feed.connection({ session: 's1', user: 'ana', client, fetch: echoFetch() }),
      agents: AGENTS,
    }).start()
  })
  hooks.afterEach(function () {
    session.stop()
  })

  test('shows the user turn and the agent turn in the path after a message', async function (assert) {
    const sink = feed.sink()
    const shown = session
    await render(<template><Thread @session={{shown}} /></template>)
    const thread = new ThreadHarness(ember())
    await session.send('Hello')
    for (const resource of PUBLISHED) sink.apply(upsert(resource))
    await settled()
    assert.deepEqual(
      session.path.map(turn => `${turn.author}:${turn.id}`),
      ['user:turn-1', 'agent:turn-3'],
    )
    assert.strictEqual(session.turns.length, 2)
    await thread.authors.should.eql(['Ana', 'Ada the planner'])
  })

  test('shows the user turn with no wait for the feed', async function (assert) {
    const shown = session
    await render(<template><Thread @session={{shown}} /></template>)
    const thread = new ThreadHarness(ember())
    await session.send('Hello')
    await settled()
    assert.strictEqual(session.commandError, null)
    assert.deepEqual(
      session.path.map(turn => `${turn.author}:${turn.id}`),
      ['user:turn-1', 'agent:turn-3'],
    )
    await thread.authors.should.eql(['Ana', 'Ada the planner'])
  })
})

import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { FakeProvider } from '@foreman-ts/test-support'
import { Vault, hookMatches, verifyWebhookSignature } from '../src/index.ts'
import type { WebhookFetch } from '../src/index.ts'
import { agentTurn, fakeRunner, send, testServer, until } from './helpers.ts'

describe('hooks', () => {
  it('match an event by its type, by type and kind, or by *', () => {
    const done = {
      v: 1 as const,
      session: 's',
      seq: 0,
      at: '2026-12-04T10:00:00Z',
      type: 'notification' as const,
      kind: 'run-done' as const,
      title: 'Done',
    }
    expect(hookMatches('notification', done)).toBe(true)
    expect(hookMatches('notification.run-done', done)).toBe(true)
    expect(hookMatches('notification.error', done)).toBe(false)
    expect(hookMatches('*', done)).toBe(true)
    expect(hookMatches('machine', done)).toBe(false)
  })

  it('send a signed POST for each session event that an enabled hook names', async () => {
    const vault = new Vault({ key: randomBytes(32) })
    await vault.put('webhook-secret', 'hook-s3cret')
    const sent: { url: string; body: string; signature: string }[] = []
    const fetch: WebhookFetch = async (url, init) => {
      sent.push({ url, body: init.body, signature: init.headers['foreman-signature'] ?? '' })
      return Response.json({})
    }
    const server = testServer({
      vault,
      webhooks: {
        allow: ['hooks.example.com'],
        fetch,
        lookup: async () => ['93.184.216.34'],
        secretRef: 'vault:webhook-secret',
      },
      runTurn: fakeRunner(new FakeProvider([FakeProvider.text('Hi')])),
    })
    // The server calls the hooks in this order, so a call of `off` comes before the call of `done`.
    for (const [name, event, enabled] of [
      ['off', 'notification', false],
      ['done', 'notification.run-done', true],
    ] as const)
      expect(
        (
          await send(server, 'POST', '/foreman/hooks', {
            body: {
              data: {
                type: 'hook',
                attributes: { name, event, enabled, url: `https://hooks.example.com/${name}` },
              },
            },
          })
        ).status,
      ).toBe(201)
    const { turn, session } = await agentTurn(server)
    await server.runtime.settled(turn)
    await until(() => sent.length > 0)
    expect(sent.map(call => call.url)).toEqual(['https://hooks.example.com/done'])
    expect(JSON.parse(sent[0]?.body ?? '{}')).toMatchObject({
      hook: 'done',
      event: { type: 'notification', kind: 'run-done', session, turn },
    })
    expect(
      verifyWebhookSignature('hook-s3cret', sent[0]?.signature ?? '', sent[0]?.body ?? ''),
    ).toBe(true)
  })
})

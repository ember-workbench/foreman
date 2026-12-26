import { describe, expect, it } from 'vitest'
import { WebhookError, callWebhook, signWebhook, verifyWebhookSignature } from '../src/index.ts'
import type { WebhookFetch } from '../src/index.ts'

interface Sent {
  url: string
  init: { method: string; headers: Record<string, string>; body: string; redirect: string }
}

function fakeFetch(answer: () => Response = () => Response.json({ ok: true })) {
  const sent: Sent[] = []
  const fetch: WebhookFetch = async (url, init) => {
    sent.push({ url, init })
    return answer()
  }
  return { fetch, sent }
}

const NOW = 1_800_000_000_000
/** A resolver that gives a public address (ADR 0108). */
const lookup = async () => ['93.184.216.34']

describe('webhook signatures', () => {
  it('signs the time and the body with HMAC-SHA256', () => {
    const header = signWebhook('s3cret', NOW, '{"a":1}')
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/)
    expect(verifyWebhookSignature('s3cret', header, '{"a":1}', { now: NOW })).toBe(true)
  })

  it('refuses another body, another secret and an old signature', () => {
    const header = signWebhook('s3cret', NOW, '{"a":1}')
    expect(verifyWebhookSignature('s3cret', header, '{"a":2}', { now: NOW })).toBe(false)
    expect(verifyWebhookSignature('other', header, '{"a":1}', { now: NOW })).toBe(false)
    expect(verifyWebhookSignature('s3cret', header, '{"a":1}', { now: NOW + 301_000 })).toBe(false)
    expect(verifyWebhookSignature('s3cret', 'nonsense', '{"a":1}', { now: NOW })).toBe(false)
  })
})

describe('callWebhook', () => {
  it('sends a signed POST and gives the JSON answer', async () => {
    const { fetch, sent } = fakeFetch(() => Response.json({ result: 42 }))
    const answer = await callWebhook({
      url: 'https://tools.example.com/run',
      body: { name: 'add', arguments: { a: 40, b: 2 } },
      secret: 's3cret',
      allow: ['tools.example.com'],
      fetch,
      lookup,
      now: () => NOW,
    })
    expect(answer).toEqual({ result: 42 })
    const [request] = sent
    expect(request?.url).toBe('https://tools.example.com/run')
    expect(request?.init.method).toBe('POST')
    expect(request?.init.redirect).toBe('manual')
    expect(request?.init.headers['content-type']).toBe('application/json')
    const signature = request?.init.headers['foreman-signature'] ?? ''
    expect(
      verifyWebhookSignature('s3cret', signature, request?.init.body ?? '', { now: NOW }),
    ).toBe(true)
  })

  it('refuses a host that is not on the allow list, with no request', async () => {
    const { fetch, sent } = fakeFetch()
    const call = (url: string, allow: string[] = ['*.example.com']) =>
      callWebhook({ url, body: {}, secret: 's', allow, fetch, lookup })
    await expect(call('https://evil.test/x')).rejects.toBeInstanceOf(WebhookError)
    await expect(call('https://169.254.169.254/latest')).rejects.toBeInstanceOf(WebhookError)
    await expect(call('http://a.example.com/x')).rejects.toThrow(/https/)
    await expect(call('https://user:pw@a.example.com/x')).rejects.toBeInstanceOf(WebhookError)
    await expect(call('https://example.com.evil.test/x')).rejects.toBeInstanceOf(WebhookError)
    await expect(call('not a url')).rejects.toBeInstanceOf(WebhookError)
    expect(sent).toEqual([])
    await expect(call('https://a.example.com/x')).resolves.toEqual({ ok: true })
  })

  // ADR 0108: a host on the allow list that resolves to a private address is refused.
  it('refuses a host that resolves to a private, loopback or link-local address', async () => {
    const { fetch, sent } = fakeFetch()
    const call = (
      addresses: string[],
      url = 'https://a.example.com/x',
      allow = ['a.example.com'],
    ) => callWebhook({ url, body: {}, secret: 's', allow, fetch, lookup: async () => addresses })
    for (const address of [
      '10.0.0.5',
      '127.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '0.0.0.0',
    ])
      await expect(call(['93.184.216.34', address])).rejects.toThrow(
        /private, loopback or link-local/,
      )
    await expect(call([])).rejects.toThrow(/does not resolve/)
    await expect(call(['93.184.216.34'], 'https://127.0.0.1/x', ['127.0.0.1'])).rejects.toThrow(
      /private/,
    )
    expect(sent).toEqual([])
    await expect(
      callWebhook({
        url: 'https://a.example.com/x',
        body: {},
        secret: 's',
        allow: ['a.example.com'],
        allowPrivate: true,
        fetch,
        lookup: async () => ['127.0.0.1'],
      }),
    ).resolves.toEqual({ ok: true })
  })

  it('allows plain HTTP only when the host asks for it', async () => {
    const { fetch } = fakeFetch()
    await expect(
      callWebhook({
        url: 'http://localhost:4000/x',
        body: {},
        secret: 's',
        allow: ['localhost'],
        allowHttp: true,
        allowPrivate: true,
        fetch,
      }),
    ).resolves.toEqual({ ok: true })
  })

  it('fails on an answer that is not 2xx, on a redirect, and on a body that is not JSON', async () => {
    const options = {
      url: 'https://a.example.com/x',
      body: {},
      secret: 's',
      allow: ['a.example.com'],
      lookup,
    }
    const status = fakeFetch(() => new Response('no', { status: 500 }))
    await expect(callWebhook({ ...options, fetch: status.fetch })).rejects.toThrow(/500/)
    const redirect = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254' } }),
    )
    await expect(callWebhook({ ...options, fetch: redirect.fetch })).rejects.toThrow(/302/)
    const text = fakeFetch(() => new Response('plain'))
    await expect(callWebhook({ ...options, fetch: text.fetch })).rejects.toThrow(/JSON/)
  })

  it('stops the read of an answer at the limit', async () => {
    let chunks = 0
    let cancelled = false
    const endless = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: controller => {
              chunks += 1
              if (chunks > 50) controller.close()
              else controller.enqueue(new Uint8Array(100))
            },
            cancel: () => void (cancelled = true),
          }),
        ),
    )
    const call = {
      url: 'https://a.example.com/x',
      body: {},
      secret: 's',
      allow: ['a.example.com'],
      maxResponseBytes: 1000,
      lookup,
    }
    await expect(callWebhook({ ...call, fetch: endless.fetch })).rejects.toThrow(/too large/)
    expect(chunks).toBeLessThan(20)
    expect(cancelled).toBe(true)
  })

  it('takes an answer of the largest size, with a character of many bytes', async () => {
    const answer = 'é'.repeat(499)
    const exact = fakeFetch(() => Response.json(answer))
    const call = {
      url: 'https://a.example.com/x',
      body: {},
      secret: 's',
      allow: ['a.example.com'],
      lookup,
      fetch: exact.fetch,
    }
    expect(await callWebhook({ ...call, maxResponseBytes: 1000 })).toBe(answer)
    await expect(callWebhook({ ...call, maxResponseBytes: 999 })).rejects.toThrow(/999 bytes/)
    const empty = fakeFetch(() => new Response(null))
    await expect(callWebhook({ ...call, fetch: empty.fetch })).rejects.toThrow(/not JSON/)
  })

  it('fails on an answer that is too large', async () => {
    const big = fakeFetch(() => new Response(JSON.stringify({ text: 'x'.repeat(2000) })))
    await expect(
      callWebhook({
        url: 'https://a.example.com/x',
        body: {},
        secret: 's',
        allow: ['a.example.com'],
        maxResponseBytes: 1000,
        fetch: big.fetch,
        lookup,
      }),
    ).rejects.toThrow(/large/)
  })
})

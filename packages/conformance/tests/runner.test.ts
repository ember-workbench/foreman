import { describe, expect, it } from 'vitest'
import { POLL_TRIES, runCase, runSuite } from '../src/index.ts'
import type { ConformanceCase, FetchLike } from '../src/index.ts'

const created: ConformanceCase = {
  id: 'session-create',
  title: 'A new session can be read',
  covers: ['resources'],
  steps: [
    {
      request: {
        method: 'POST',
        path: '/foreman/sessions',
        body: { data: { type: 'session', attributes: { mode: 'strict' } } },
      },
      expect: {
        status: 201,
        headers: { 'content-type': '$prefix:application/vnd.api+json' },
        body: { data: { type: 'session', id: '$capture:session' } },
      },
    },
    {
      request: { method: 'GET', path: '/foreman/sessions/${session}' },
      expect: { status: 200, body: { data: { id: '${session}' } } },
    },
  ],
}

/** A fake server: it records each request and answers from a list. */
function fakeServer(
  answers: { status: number; body?: unknown; headers?: Record<string, string> }[],
) {
  const requests: {
    url: string
    method: string
    headers: Record<string, string>
    body?: string
  }[] = []
  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body })
    const answer = answers.shift()
    if (!answer) throw new Error('no answer left')
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/vnd.api+json', ...answer.headers },
    })
  }
  return { fetch, requests }
}

describe('the runner', () => {
  it('sends each request with the token, the version and the media type, and uses captures', async () => {
    const server = fakeServer([
      { status: 201, body: { data: { type: 'session', id: 's1' } } },
      { status: 200, body: { data: { type: 'session', id: 's1' } } },
    ])
    const result = await runCase(created, { baseUrl: 'http://x', fetch: server.fetch })
    expect(result).toEqual({ id: 'session-create', ok: true })
    expect(server.requests[0]).toEqual({
      url: 'http://x/foreman/sessions',
      method: 'POST',
      headers: {
        accept: 'application/vnd.api+json',
        authorization: 'Bearer conformance',
        'content-type': 'application/vnd.api+json',
        'foreman-version': '1',
      },
      body: '{"data":{"type":"session","attributes":{"mode":"strict"}}}',
    })
    expect(server.requests[1]?.url).toBe('http://x/foreman/sessions/s1')
  })

  it('uses the token of `auth`, and sends no token for `none`', async () => {
    const server = fakeServer([{ status: 401 }, { status: 401 }, { status: 429 }])
    const step = (auth: 'none' | 'invalid' | 'limited') => ({
      id: `auth-${auth}`,
      title: 't',
      covers: ['auth' as const],
      steps: [
        {
          request: { method: 'GET' as const, path: '/foreman/tools', auth },
          expect: { status: 401 },
        },
      ],
    })
    await runCase(step('none'), { baseUrl: 'http://x', fetch: server.fetch })
    await runCase(step('invalid'), { baseUrl: 'http://x', fetch: server.fetch })
    await runCase(step('limited'), { baseUrl: 'http://x', fetch: server.fetch })
    expect(server.requests.map(request => request.headers['authorization'])).toEqual([
      undefined,
      'Bearer conformance-invalid',
      'Bearer conformance-limited',
    ])
  })

  it('reports the step, the path and the reason of a failure', async () => {
    const server = fakeServer([{ status: 201, body: { data: { type: 'turn', id: 's1' } } }])
    const result = await runCase(created, { baseUrl: 'http://x', fetch: server.fetch })
    expect(result).toEqual({
      id: 'session-create',
      ok: false,
      step: 0,
      path: 'body.data.type',
      message: 'expected "session", got "turn"',
    })
  })

  it('reports a wrong status and a body that is not JSON', async () => {
    const wrong = fakeServer([{ status: 500 }])
    expect(await runCase(created, { baseUrl: 'http://x', fetch: wrong.fetch })).toMatchObject({
      ok: false,
      path: 'status',
      message: 'expected 201, got 500',
    })
    const text: FetchLike = async () => new Response('oops', { status: 201 })
    expect(await runCase(created, { baseUrl: 'http://x', fetch: text })).toMatchObject({
      ok: false,
      path: 'body',
      message: 'is not JSON',
    })
  })

  it('reports a header that is wrong or missing, and an answer that differs at the root', async () => {
    const wrong = fakeServer([
      {
        status: 201,
        body: { data: { type: 'session', id: 's1' } },
        headers: { 'content-type': 'text/plain' },
      },
    ])
    expect(await runCase(created, { baseUrl: 'http://x', fetch: wrong.fetch })).toMatchObject({
      ok: false,
      step: 0,
      path: 'headers.content-type',
      message: 'expected a value that starts with "application/vnd.api+json", got "text/plain"',
    })
    const missing: FetchLike = async () =>
      new Response(new Blob([JSON.stringify({ data: { type: 'session', id: 's1' } })]), {
        status: 201,
      })
    expect(await runCase(created, { baseUrl: 'http://x', fetch: missing })).toMatchObject({
      ok: false,
      path: 'headers.content-type',
      message: 'is missing',
    })
    const root: ConformanceCase = {
      ...created,
      steps: [{ request: created.steps[0]!.request, expect: { status: 201, body: ['x'] } }],
    }
    const listed = fakeServer([{ status: 201, body: { data: 1 } }])
    expect(await runCase(root, { baseUrl: 'http://x', fetch: listed.fetch })).toMatchObject({
      ok: false,
      path: 'body',
      message: 'expected a list, got {"data":1}',
    })
  })

  const polled: ConformanceCase = {
    id: 'turn-poll',
    title: 'The runner asks again until the turn is done',
    covers: ['resources'],
    steps: [
      {
        poll: true,
        request: { method: 'GET', path: '/foreman/turns/t1' },
        expect: { status: 200, body: { data: { attributes: { state: 'done' } } } },
      },
    ],
  }
  const turn = (state: string) => ({
    status: 200,
    body: { data: { type: 'turn', id: 't1', attributes: { state } } },
  })

  it('sends a poll step again, with a pause, until the answer matches', async () => {
    const server = fakeServer([turn('pending'), { status: 404 }, turn('done')])
    const pauses: number[] = []
    const sleep = async (ms: number) => {
      pauses.push(ms)
    }
    const result = await runCase(polled, { baseUrl: 'http://x', fetch: server.fetch, sleep })
    expect(result).toEqual({ id: 'turn-poll', ok: true })
    expect(server.requests).toHaveLength(3)
    expect(pauses).toEqual([50, 50])
  })

  it('reports the last failure of a poll step after the last try', async () => {
    const server = fakeServer(Array.from({ length: POLL_TRIES }, () => turn('pending')))
    const result = await runCase(polled, {
      baseUrl: 'http://x',
      fetch: server.fetch,
      sleep: async () => {},
    })
    expect(result).toEqual({
      id: 'turn-poll',
      ok: false,
      step: 0,
      path: 'body.data.attributes.state',
      message: 'expected "done", got "pending"',
    })
    expect(server.requests).toHaveLength(POLL_TRIES)
  })

  it('reports a request that gets no answer, and goes on with the next case', async () => {
    const server = fakeServer([
      { status: 201, body: { data: { type: 'session', id: 's1' } } },
      { status: 200, body: { data: { type: 'session', id: 's1' } } },
    ])
    const failures: unknown[] = [
      new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }),
      new TypeError('Failed to parse URL'),
      'gone',
      new TypeError('fetch failed', {
        cause: new AggregateError([new Error('refused ::1'), new Error('refused 127.0.0.1')]),
      }),
    ]
    const fetch: FetchLike = async (url, init) => {
      const failure = failures.shift()
      if (failure !== undefined) throw failure
      return server.fetch(url, init)
    }
    const report = await runSuite([created, created, created, created, created], {
      baseUrl: 'http://x',
      fetch,
    })
    const failed = { id: 'session-create', ok: false, step: 0, path: 'request' }
    expect(report.results).toEqual([
      { ...failed, message: 'connect ECONNREFUSED' },
      { ...failed, message: 'Failed to parse URL' },
      { ...failed, message: 'gone' },
      { ...failed, message: 'refused ::1, refused 127.0.0.1' },
      { id: 'session-create', ok: true },
    ])
  })

  it('sends a poll step again after a request with no answer', async () => {
    const server = fakeServer([turn('done')])
    let calls = 0
    const fetch: FetchLike = async (url, init) => {
      calls += 1
      if (calls === 1) throw new Error('reset')
      return server.fetch(url, init)
    }
    const result = await runCase(polled, { baseUrl: 'http://x', fetch, sleep: async () => {} })
    expect(result).toEqual({ id: 'turn-poll', ok: true })
  })

  it('runs a suite and counts the results', async () => {
    const server = fakeServer([
      { status: 201, body: { data: { type: 'session', id: 's1' } } },
      { status: 200, body: { data: { type: 'session', id: 's1' } } },
      { status: 500 },
    ])
    const report = await runSuite([created, created], { baseUrl: 'http://x', fetch: server.fetch })
    expect(report.passed).toBe(1)
    expect(report.failed).toBe(1)
  })
})

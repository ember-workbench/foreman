import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ForemanServer, ListenOptions } from '@foreman-ts/server'
import { runCli } from '../src/index.ts'
import type { CliIo } from '../src/index.ts'
import { until } from './helpers.ts'

/** Starts `foreman dev` with a fake `listen`, and gives the server that it serves. */
function dev(args: string[], io: Partial<CliIo> = {}) {
  let out = ''
  let errors = ''
  let served: { server: ForemanServer; options: ListenOptions } | null = null
  let stop = () => {}
  const stopped = new Promise<void>(resolve => {
    stop = resolve
  })
  let closed = false
  const done = runCli(['dev', ...args], {
    stdout: text => {
      out += text
    },
    stderr: text => {
      errors += text
    },
    stdin: new PassThrough(),
    env: {},
    listen: async (server, options) => {
      served = { server, options }
      const port = options.port ?? 4000
      return {
        port,
        url: `http://${options.hostname ?? 'localhost'}:${port}`,
        close: async () => {
          closed = true
        },
      }
    },
    stopped: () => stopped,
    ...io,
  })
  return {
    done,
    stop,
    out: () => out,
    errors: () => errors,
    served: () => served,
    closed: () => closed,
  }
}

/** Sends a request to the served server in process. */
async function call(server: ForemanServer, path: string, token: string) {
  const response = await server.fetch(
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.api+json' },
    }),
  )
  return { status: response.status, body: (await response.json()) as unknown }
}

describe('foreman dev', () => {
  it('serves a Foreman server on the port, with the token, until it stops', async () => {
    const run = dev(['--port', '4123', '--token', 'local'])
    await until(() => run.served() !== null && run.out().includes('http://localhost:4123'))
    const served = run.served()
    expect(served?.options.port).toBe(4123)
    if (served === null) throw new Error('not served')
    expect((await call(served.server, '/foreman/tools', 'local')).status).toBe(200)
    expect((await call(served.server, '/foreman/tools', 'wrong')).status).toBe(401)
    expect(run.closed()).toBe(false)
    run.stop()
    expect(await run.done).toBe(0)
    expect(run.closed()).toBe(true)
  })

  it('listens only on localhost, unless --host names a host', async () => {
    for (const [args, hostname] of [
      [[], 'localhost'],
      [['--host', '0.0.0.0'], '0.0.0.0'],
    ] as const) {
      const run = dev([...args])
      await until(() => run.served() !== null)
      expect(run.served()?.options.hostname).toBe(hostname)
      run.stop()
      await run.done
    }
  })

  it('uses the token "dev" when no token is set', async () => {
    const run = dev([])
    await until(() => run.served() !== null)
    const served = run.served()
    if (served === null) throw new Error('not served')
    expect(run.out()).toContain('Token: dev')
    expect((await call(served.server, '/foreman/tools', 'dev')).status).toBe(200)
    run.stop()
    await run.done
  })

  it('applies a config file at the start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'foreman-dev-'))
    writeFileSync(join(dir, 'foreman.config.json'), JSON.stringify({ tools: [{ name: 'search' }] }))
    const run = dev(['-f', 'foreman.config.json'], { cwd: dir })
    await until(() => run.out().includes('1 created'))
    const served = run.served()
    if (served === null) throw new Error('not served')
    expect((await served.server.registry.list('tool')).map(tool => tool.attributes.name)).toEqual([
      'search',
    ])
    run.stop()
    await run.done
  })

  it('runs agent turns with the echo agent when no module gives a runner', async () => {
    const run = dev([])
    await until(() => run.served() !== null)
    const served = run.served()
    if (served === null) throw new Error('not served')
    let out = ''
    const io: CliIo = {
      fetch: async (input, init) => served.server.fetch(new Request(input, init)),
      stdout: text => {
        out += text
      },
      stderr: text => {
        out += text
      },
      stdin: new PassThrough(),
      env: { FOREMAN_URL: 'http://localhost:4000', FOREMAN_TOKEN: 'dev', FOREMAN_USER: 'dev' },
    }
    expect(await runCli(['agent', 'add', 'Echo', '--kind', 'loop'], io)).toBe(0)
    expect(await runCli(['chat', '--message', 'Hello'], io)).toBe(0)
    expect(out).toContain('Echo: Hello')
    run.stop()
    await run.done
  })

  it('takes server options from a module: server tools and a turn runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'foreman-dev-'))
    writeFileSync(
      join(dir, 'foreman.server.mjs'),
      [
        'export default {',
        "  tools: { clock: () => 'noon' },",
        '  runTurn: async run => {',
        "    const outcome = await run.callTool({ name: 'clock', arguments: {} })",
        "    await run.text(outcome.ok ? `It is ${outcome.result}.` : 'No clock.')",
        '  },',
        '}',
      ].join('\n'),
    )
    const run = dev(['--module', 'foreman.server.mjs'], { cwd: dir })
    await until(() => run.served() !== null)
    const served = run.served()
    if (served === null) throw new Error('not served')
    let out = ''
    const io: CliIo = {
      fetch: async (input, init) => served.server.fetch(new Request(input, init)),
      stdout: text => {
        out += text
      },
      stderr: text => {
        out += text
      },
      stdin: new PassThrough(),
      env: { FOREMAN_TOKEN: 'dev', FOREMAN_USER: 'dev' },
    }
    await runCli(['tool', 'add', 'clock', '--approval', 'auto'], io)
    await runCli(['agent', 'add', 'Clock', '--kind', 'loop'], io)
    expect(await runCli(['chat', '--message', 'Time?'], io)).toBe(0)
    expect(out).toContain('It is noon.')
    run.stop()
    await run.done
  })

  it('refuses a module that does not give an object', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'foreman-dev-'))
    writeFileSync(join(dir, 'bad.mjs'), 'export default 42\n')
    const run = dev(['--module', 'bad.mjs'], { cwd: dir })
    expect(await run.done).toBe(1)
    expect(run.errors()).toContain('must export an object')
  })

  it('serves on a real port with the listen of @foreman-ts/server', async () => {
    let out = ''
    let stop = () => {}
    const stopped = new Promise<void>(resolve => {
      stop = resolve
    })
    const done = runCli(['dev', '--port', '0', '--host', '127.0.0.1'], {
      stdout: text => {
        out += text
      },
      stderr: text => {
        out += text
      },
      env: {},
      stopped: () => stopped,
    })
    await until(() => /http:\/\/127\.0\.0\.1:\d+/.test(out), 5000)
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0] ?? ''
    const response = await fetch(`${url}/foreman/version`)
    expect(await response.json()).toEqual({ versions: [1] })
    stop()
    expect(await done).toBe(0)
  })
})

describe('devModuleOptions', () => {
  it('passes allowPrivate to the webhook settings, so a local webhook works in foreman dev', async () => {
    const { devModuleOptions } = await import('../src/dev.ts')
    const options = devModuleOptions(
      { webhooks: { allow: ['localhost'], secretRef: 'env:HOOK', allowPrivate: true } },
      'foreman.dev.ts',
    )
    expect(options.webhooks?.allowPrivate).toBe(true)
  })
})

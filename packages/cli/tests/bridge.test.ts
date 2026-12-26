import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RunTurn, ToolOutcome } from '@foreman-ts/server'
import { run, testServer, until } from './helpers.ts'
import type { TestServer } from './helpers.ts'

/** A folder with a bridge module. */
function bridgeModule(source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'foreman-bridge-'))
  writeFileSync(join(dir, 'tools.mjs'), source)
  return dir
}

const READ_FILE = [
  'export default {',
  '  tools: {',
  "    read_file: ({ path }) => 'The text of ' + path,",
  '    fail: () => {',
  "      throw new Error('The disk is not there.')",
  '    },',
  '  },',
  '}',
].join('\n')

/** A turn runner that calls one tool and keeps the outcome. */
function caller(name: string, outcomes: ToolOutcome[]): RunTurn {
  return async turn => {
    const outcome = await turn.callTool({ name, arguments: { path: 'a.txt' } })
    outcomes.push(outcome)
    await turn.text(outcome.ok ? 'ok' : 'not ok')
  }
}

async function tool(server: TestServer, name: string, execution = 'bridge') {
  await server.resources.create('tool', {
    data: { type: 'tool', attributes: { name, execution, approval: 'auto' } },
  })
}

/** Makes a session and starts an agent turn in it. Gives the turn. */
async function agentTurn(server: TestServer) {
  const agent = await server.resources.create('agent', {
    data: { type: 'agent', attributes: { name: `Agent ${Math.random()}`, kind: 'loop' } },
  })
  const session = await server.resources.create('session', {
    data: { type: 'session', attributes: { mode: 'strict' } },
  })
  await server.runtime.opened(session)
  const turn = await server.resources.create('turn', {
    data: {
      type: 'turn',
      attributes: { author: 'agent', authorId: agent.id },
      relationships: { session: { data: { type: 'session', id: session.id } } },
    },
  })
  await server.runtime.startAgentTurn(turn, session.id)
  return { session: session.id, turn: turn.id }
}

/** Starts `foreman bridge` and gives a function that stops it. */
function bridge(server: TestServer, dir: string, args: string[] = []) {
  let out = ''
  let errors = ''
  let stop = () => {}
  const stopped = new Promise<void>(resolve => {
    stop = resolve
  })
  const done = run(server, ['bridge', '--module', 'tools.mjs', '--poll', '10', ...args], {
    cwd: dir,
    stopped: () => stopped,
    stdout: text => {
      out += text
    },
    stderr: text => {
      errors += text
    },
  })
  return { done, stop, out: () => out, errors: () => errors }
}

describe('foreman bridge', () => {
  it('runs a bridge tool call of the server on this machine and sends the result', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('read_file', outcomes) })
    await tool(server, 'read_file')
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => running.out().includes('The bridge is ready'))
    const { turn } = await agentTurn(server)
    await until(() => outcomes.length > 0, 5000)
    await server.runtime.settled(turn)
    expect(outcomes[0]).toMatchObject({ ok: true, result: 'The text of a.txt' })
    await until(() => running.out().includes('read_file'))
    running.stop()
    expect((await running.done).code).toBe(0)
    server.close()
  })

  it('gets a call that the server sent before the bridge joined the session', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('read_file', outcomes) })
    await tool(server, 'read_file')
    await agentTurn(server)
    await until(() => server.bridge.pendingToolCalls === 1)
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => outcomes.length > 0, 5000)
    expect(outcomes[0]).toMatchObject({ ok: true, result: 'The text of a.txt' })
    running.stop()
    await running.done
    server.close()
  })

  it('does not run a call again that has a result', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('read_file', outcomes) })
    await tool(server, 'read_file')
    const first = bridge(server, bridgeModule(READ_FILE))
    await until(() => first.out().includes('The bridge is ready'))
    const { turn } = await agentTurn(server)
    await server.runtime.settled(turn)
    await until(() => outcomes.length > 0, 5000)
    first.stop()
    await first.done
    // A second bridge replays the room. The call has a result, so it does not run again.
    const second = bridge(server, bridgeModule(READ_FILE))
    await until(() => second.out().includes('The bridge is ready'))
    await new Promise(resolve => setTimeout(resolve, 100))
    second.stop()
    await second.done
    expect(second.out()).not.toContain('Ran read_file')
    expect(second.errors()).not.toContain('The call')
    server.close()
  })

  it('sends the error of a tool that throws', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('fail', outcomes) })
    await tool(server, 'fail')
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => running.out().includes('The bridge is ready'))
    await agentTurn(server)
    await until(() => outcomes.length > 0, 5000)
    expect(outcomes[0]).toMatchObject({ ok: false, error: 'The disk is not there.' })
    running.stop()
    await running.done
    server.close()
  })

  it('does not answer a call of a tool that the module does not have', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('other', outcomes), clientToolTimeoutMs: 100 })
    await tool(server, 'other', 'client')
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => running.out().includes('The bridge is ready'))
    await agentTurn(server)
    await until(() => outcomes.length > 0, 5000)
    expect(outcomes[0]).toMatchObject({ ok: false, error: 'No client ran the tool in time.' })
    running.stop()
    await running.done
    server.close()
  })

  it('registers the tools of the module as bridge tools with --register', async () => {
    const server = testServer()
    const dir = bridgeModule(
      [
        'export default () => ({',
        '  tools: {',
        '    read_file: {',
        "      description: 'Reads a file on the machine of the developer.',",
        "      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },",
        "      approval: 'auto',",
        "      run: ({ path }) => 'The text of ' + path,",
        '    },',
        '  },',
        '})',
      ].join('\n'),
    )
    const running = bridge(server, dir, ['--register'])
    await until(() => running.out().includes('The bridge is ready'))
    running.stop()
    await running.done
    const tools = await server.registry.list('tool')
    expect(tools.map(item => item.attributes)).toEqual([
      expect.objectContaining({
        name: 'read_file',
        execution: 'bridge',
        approval: 'auto',
        description: 'Reads a file on the machine of the developer.',
      }),
    ])
    server.close()
  })

  it('warns about a tool that is not in the registry or that does not run in the bridge', async () => {
    const server = testServer()
    await tool(server, 'read_file', 'server')
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => running.out().includes('The bridge is ready'))
    running.stop()
    await running.done
    expect(running.errors()).toContain('The tool read_file has the execution server')
    expect(running.errors()).toContain('The registry has no tool fail')
    server.close()
  })

  it('tries again to join a session, and tells one time that it cannot', async () => {
    const outcomes: ToolOutcome[] = []
    let allowed = false
    const server = testServer({
      runTurn: caller('read_file', outcomes),
      authorize: (_principal, action) => action !== 'join' || allowed,
    })
    await tool(server, 'read_file')
    const { session } = await agentTurn(server)
    const running = bridge(server, bridgeModule(READ_FILE))
    await until(() => running.out().includes('The bridge is ready: 2 tools, 0 sessions'))
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(running.errors().split(`cannot join the session ${session}`)).toHaveLength(2)
    allowed = true
    await until(() => outcomes.length > 0, 5000)
    expect(outcomes[0]).toMatchObject({ ok: true })
    running.stop()
    await running.done
    server.close()
  })

  it('joins only the sessions of --session', async () => {
    const outcomes: ToolOutcome[] = []
    const server = testServer({ runTurn: caller('read_file', outcomes), clientToolTimeoutMs: 300 })
    await tool(server, 'read_file')
    const { session } = await agentTurn(server)
    await agentTurn(server)
    const running = bridge(server, bridgeModule(READ_FILE), ['--session', session])
    await until(() => outcomes.length === 2, 5000)
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1)
    running.stop()
    await running.done
    server.close()
  })

  it('refuses a poll time that is not a positive number', async () => {
    for (const poll of ['0', '-5', 'x', 'Infinity']) {
      const result = await run(testServer(), ['bridge', '--module', 'x.mjs', `--poll=${poll}`])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(`The poll time must be a positive number: ${poll}`)
    }
  })

  it('tells one time in each look that it cannot list the sessions', async () => {
    const server = testServer()
    let down = false
    let lists = 0
    let errors = ''
    let out = ''
    let stop = () => {}
    const stopped = new Promise<void>(resolve => {
      stop = resolve
    })
    const done = run(server, ['bridge', '--module', 'tools.mjs', '--poll', '10'], {
      cwd: bridgeModule(READ_FILE),
      stopped: () => stopped,
      fetch: async (input, init) => {
        if (down && String(input).endsWith('/foreman/sessions')) {
          lists += 1
          // A slow answer: the next look waits for it.
          await new Promise(resolve => setTimeout(resolve, 50))
          throw new Error('The server is down.')
        }
        return server.fetch(new Request(input, init))
      },
      stdout: text => {
        out += text
      },
      stderr: text => {
        errors += text
      },
    })
    await until(() => out.includes('The bridge is ready'))
    down = true
    await until(() => lists > 0)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(lists).toBe(1)
    await until(() => errors.includes('cannot list the sessions'))
    expect(errors).toContain('The server is down.')
    await until(() => lists > 1)
    stop()
    expect((await done).code).toBe(0)
    server.close()
  })

  it('refuses a module with no tools, or a tool that has no run function', async () => {
    const { bridgeTools } = await import('../src/bridge.ts')
    for (const value of [null, 'x', {}, { tools: [] }, { tools: 1 }])
      expect(() => bridgeTools(value, '/m.mjs')).toThrow(
        'The module /m.mjs must export an object with tools.',
      )
    expect(() => bridgeTools({ tools: {} }, '/m.mjs')).toThrow('The module /m.mjs has no tools.')
    for (const tool of [1, null, {}, { run: 'x' }])
      expect(() => bridgeTools({ tools: { x: tool } }, '/m.mjs')).toThrow(
        'The tools.x of the module /m.mjs must be a function, or an object with a run function.',
      )
    const run = () => 1
    expect(bridgeTools({ tools: { x: { run, approval: 'auto', other: 1 } } }, '/m')).toEqual([
      { name: 'x', run, entry: { name: 'x', execution: 'bridge', approval: 'auto' } },
    ])
  })

  it('needs a module with tools', async () => {
    const result = await run(testServer(), ['bridge', '--module', 'tools.mjs'], {
      cwd: bridgeModule('export default { tools: { x: 42 } }'),
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('tools.x')
  })
})

import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import { agentContract } from '@foreman-ts/core/contract'
import { AcpAgent, StdioAgent } from '../src/index.ts'

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).pathname

/** An ACP agent on the fake CLI agent, for one scenario. */
const acpAgent = (
  scenario: string,
  stderr?: (text: string) => void,
  extra: { keepSession?: boolean } = {},
) =>
  new AcpAgent({
    name: 'fake-acp',
    command: process.execPath,
    args: [fixture('acp-agent.ts'), scenario],
    cwd: tmpdir(),
    ...(stderr ? { stderr } : {}),
    ...extra,
  })

const keep = { keepSession: true }

const stdioAgent = (scenario: string, extra: { promptArgs?: (prompt: string) => string[] } = {}) =>
  new StdioAgent({
    name: 'fake-stdio',
    command: process.execPath,
    args: [fixture('stdio-agent.ts'), scenario],
    ...extra,
  })

async function collect(events: AsyncIterable<AgentEvent>) {
  const all: AgentEvent[] = []
  for await (const event of events) all.push(event)
  const last = all.at(-1)
  if (last?.type !== 'done') throw new Error('no done')
  return { events: all, result: last.result as TurnResult }
}

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

describe('AcpAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({
      create: context => {
        const agent = acpAgent(context.scenario)
        return { agent, dispose: () => agent.close() }
      },
      scenarios: ['text', 'history', 'tool', 'error', 'cancel', 'approval'],
      timeoutMs: 10_000,
    }))
      it(c.name, c.run, 15_000)
  })

  it('makes a session in the working folder', async () => {
    let stderr = ''
    await collect(
      acpAgent('text', text => (stderr += text)).run({ turnId: 't1', history: [user('Hi')] }),
    )
    expect(stderr).toContain(`session cwd=${tmpdir()}`)
  })

  it('sends session/cancel when the turn stops', async () => {
    let stderr = ''
    const agent = acpAgent('cancel', text => (stderr += text))
    const controller = new AbortController()
    for await (const event of agent.run(
      { turnId: 't1', history: [user('Hi')] },
      { signal: controller.signal },
    ))
      if (event.type === 'text-delta') controller.abort()
    await expect.poll(() => stderr, { timeout: 5000 }).toContain('cancel received')
  })

  it('lets a person approve a permission request', async () => {
    const { events, result } = await collect(
      acpAgent('approval').run(
        { turnId: 't1', history: [user('Hi')] },
        { approve: async () => ({ approved: true }) },
      ),
    )
    expect(result.state).toBe('done')
    expect(
      events.some(e => e.type === 'machine' && e.machine === 'tool-call' && e.event === 'approve'),
    ).toBe(true)
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'The call was allowed.' },
    ])
  })

  it('keeps the session open between turns, and sends only the new message', async () => {
    let stderr = ''
    const agent = acpAgent('session', text => (stderr += text), keep)
    const first = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    const second = await collect(
      agent.run({
        turnId: 't2',
        history: [
          user('Hi'),
          { role: 'assistant', content: [{ type: 'text', text: 'Prompt 1: Hi' }] },
          user('Again'),
        ],
      }),
    )
    expect(first.result.messages[0].message.content).toEqual([
      { type: 'text', text: 'Prompt 1: Hi' },
    ])
    expect(second.result.messages[0].message.content).toEqual([
      { type: 'text', text: 'Prompt 2: Again' },
    ])
    expect(stderr.match(/session cwd=/g)).toHaveLength(1)
    await agent.close()
    await expect.poll(() => stderr, { timeout: 5000 }).toContain('stdin closed')
  })

  it('starts a new session for each turn by default, and stops the process after it', async () => {
    let stderr = ''
    const agent = acpAgent('session', text => (stderr += text))
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    // "Prompt 1" in the second turn shows a new process: the fake counts the prompts it got.
    const second = await collect(
      agent.run({
        turnId: 't2',
        history: [
          user('Hi'),
          { role: 'assistant', content: [{ type: 'text', text: 'Prompt 1: Hi' }] },
          user('Again'),
        ],
      }),
    )
    expect(stderr.match(/session cwd=/g)).toHaveLength(2)
    expect(second.result.messages[0].message.content).toEqual([
      {
        type: 'text',
        text: 'Prompt 1: The conversation so far:\n\nUser: Hi\n\nAssistant: Prompt 1: Hi\n\nAgain',
      },
    ])
  })

  it('closes the session when the turn stops, and the next turn makes a new one', async () => {
    let stderr = ''
    const agent = acpAgent('cancel', text => (stderr += text), keep)
    const controller = new AbortController()
    for await (const event of agent.run(
      { turnId: 't1', history: [user('Hi')] },
      { signal: controller.signal },
    ))
      if (event.type === 'text-delta') controller.abort()
    await expect.poll(() => stderr, { timeout: 5000 }).toContain('stdin closed')
    const second = new AbortController()
    for await (const event of agent.run(
      { turnId: 't2', history: [user('Hi')] },
      { signal: second.signal },
    ))
      if (event.type === 'text-delta') second.abort()
    await expect.poll(() => stderr.match(/session cwd=/g)?.length, { timeout: 5000 }).toBe(2)
    await agent.close()
  })

  /** The number of processes in the stderr text that still run. */
  const running = (stderr: string) =>
    [...stderr.matchAll(/pid=(\d+)/g)].filter(([, pid]) => {
      try {
        return process.kill(Number(pid), 0)
      } catch {
        return false
      }
    }).length

  const texts = (result: TurnResult) =>
    result.messages.flatMap(entry =>
      entry.message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])),
    )

  for (const [name, extra] of [
    ['by default', {}],
    ['with keepSession', keep],
  ] as const)
    it(`never runs two turns at the same time in one session, ${name}`, async () => {
      let stderr = ''
      const agent = acpAgent('slow', text => (stderr += text), extra)
      const one = agent.run({ turnId: 't1', history: [user('One')] })
      const first = [(await one.next()).value]
      const two = collect(agent.run({ turnId: 't2', history: [user('Two')] }))
      for await (const event of one) first.push(event)
      const done = first.at(-1) as Extract<AgentEvent, { type: 'done' }>
      expect(texts(done.result)).toEqual(['Start. Prompt 1: One'])
      expect(texts((await two).result)).toEqual(['Start. Prompt 1: Two'])
      expect(stderr.match(/session cwd=/g)).toHaveLength(2)
      agent.close()
      await expect.poll(() => running(stderr), { timeout: 5000 }).toBe(0)
    })

  it('stops the process when the turn stops before the agent answers', async () => {
    let stderr = ''
    const controller = new AbortController()
    const agent = acpAgent('silent', text => {
      stderr += text
      if (stderr.includes('initialize')) controller.abort()
    })
    const { result } = await collect(
      agent.run({ turnId: 't1', history: [user('Hi')] }, { signal: controller.signal }),
    )
    expect(result.state).toBe('cancelled')
    expect(stderr).toContain('pid=')
    await expect.poll(() => running(stderr), { timeout: 3000 }).toBe(0)
  })

  it('answers an open permission request when the turn stops', async () => {
    let stderr = ''
    const controller = new AbortController()
    await collect(
      acpAgent('ask-and-wait', text => (stderr += text)).run(
        { turnId: 't1', history: [user('Hi')] },
        {
          signal: controller.signal,
          approve: () => {
            controller.abort()
            return new Promise(() => {})
          },
        },
      ),
    )
    await expect.poll(() => stderr, { timeout: 5000 }).toContain('stdin closed')
    expect(stderr).toContain('permission cancelled')
  })

  it('answers each open permission request when the turn stops', async () => {
    let stderr = ''
    const controller = new AbortController()
    await collect(
      acpAgent('ask-two', text => (stderr += text)).run(
        { turnId: 't1', history: [user('Hi')] },
        {
          signal: controller.signal,
          approve: async () => {
            // The second request comes while the first one waits.
            await new Promise(resolve => setTimeout(resolve, 100))
            controller.abort()
            return new Promise(() => {})
          },
        },
      ),
    )
    await expect.poll(() => stderr, { timeout: 5000 }).toContain('p2 cancelled')
    expect(stderr).toContain('p1 cancelled')
  })

  it('starts a new session when the process of the kept one stopped', async () => {
    let stderr = ''
    const agent = acpAgent('session', text => (stderr += text), keep)
    await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    process.kill(Number(/pid=(\d+)/.exec(stderr)?.[1]))
    await expect.poll(() => running(stderr), { timeout: 5000 }).toBe(0)
    // The agent gets the exit of the process a moment after the process is gone.
    await new Promise(resolve => setTimeout(resolve, 50))
    const { result } = await collect(agent.run({ turnId: 't2', history: [user('Again')] }))
    expect(texts(result)).toEqual(['Prompt 1: Again'])
    agent.close()
  })

  it('gives the error of an agent that refuses the session', async () => {
    const { result } = await collect(
      acpAgent('no-session').run({ turnId: 't1', history: [user('Hi')] }),
    )
    expect(result.error).toBe('Log in first.')
  })

  it('gives the exit code and stderr of an agent that stops at the start', async () => {
    const agent = new AcpAgent({
      name: 'broken',
      command: process.execPath,
      args: ['-e', 'console.error("No API key."); process.exitCode = 3'],
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.error).toBe('The agent process stopped with the code 3: No API key.')
  })

  it('fails the turn when the command does not start', async () => {
    const agent = new AcpAgent({ name: 'missing', command: '/no/such/command' })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.state).toBe('error')
    expect(result.error).toContain('/no/such/command')
  })
})

describe('StdioAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({
      create: context => stdioAgent(context.scenario),
      // Plain stdio gives only text: it has no tool calls.
      scenarios: ['text', 'history', 'error', 'cancel'],
      timeoutMs: 10_000,
    }))
      it(c.name, c.run, 15_000)
  })

  it('gives the prompt as an argument', async () => {
    const agent = stdioAgent('history', { promptArgs: prompt => ['--prompt', prompt] })
    const { result } = await collect(
      agent.run({
        turnId: 't1',
        history: [
          user('My name is Ada.'),
          { role: 'assistant', content: [{ type: 'text', text: 'Hello, Ada.' }] },
          user('What is my name?'),
        ],
      }),
    )
    expect(result.messages[0].message.content).toEqual([
      { type: 'text', text: 'Your name is Ada.\n' },
    ])
  })

  it('gives the exit code and stderr of a failed command', async () => {
    const { result } = await collect(
      stdioAgent('error').run({ turnId: 't1', history: [user('Hi')] }),
    )
    expect(result.error).toBe('The command stopped with the code 2: The remote agent failed.')
  })
})

describe('AcpAgent session updates', () => {
  const run = (scenario: string, approved = true) =>
    collect(
      acpAgent(scenario).run(
        { turnId: 't1', history: [user('Hi')] },
        { approve: async () => ({ approved }) },
      ),
    )

  const outcomes = (events: AgentEvent[]) =>
    events.flatMap(e =>
      e.type === 'tool-result'
        ? [[e.toolCall, e.outcome.ok, e.outcome.ok ? e.outcome.value : e.outcome.error]]
        : [],
    )

  it('gives the result of each tool call from its content, raw output or status', async () => {
    const { events, result } = await run('variety')
    expect(result.state).toBe('done')
    expect(outcomes(events)).toEqual([
      ['c2', true, 'Done c2'],
      ['c3', false, 'Raw c3'],
      ['c4', true, '{"n":1}'],
      ['c5', false, 'The tool failed.'],
      ['c6', true, ''],
    ])
  })

  it('names a tool call with its title when it has no name, and starts a running call', async () => {
    const { events } = await run('variety')
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', name: 'Title c1' }))
    expect(events).toContainEqual(
      expect.objectContaining({ machine: 'tool-call', id: 'c1', event: 'run' }),
    )
  })

  it('ignores a message chunk that is not text', async () => {
    const { events } = await run('variety')
    expect(events.some(e => e.type === 'text-delta')).toBe(false)
  })

  it('names a permission request with its title, or with "tool"', async () => {
    const { events } = await run('permissions', false)
    const names = events.flatMap(e => (e.type === 'approval' ? [e.request.name] : []))
    expect(names).toEqual(['Named by title', 'tool'])
  })

  it('selects the option that matches the answer, and cancels when none matches', async () => {
    const denied = await run('permissions', false)
    const allowed = await run('permissions', true)
    const said = (events: AgentEvent[]) =>
      events.flatMap(e => (e.type === 'text-delta' ? [e.text] : []))
    expect(said(denied.events)).toEqual(['cancelled\n', 'cancelled\n'])
    // The only option is allow_always for p1 (selected) and allow_once for p2 (selected).
    expect(said(allowed.events)).toEqual(['selected only\n', 'selected only\n'])
  })

  it('fails the turn when the agent refuses the prompt', async () => {
    const { result } = await run('refusal')
    expect(result.state).toBe('error')
    expect(result.error).toBe('The agent refused the prompt.')
  })
})

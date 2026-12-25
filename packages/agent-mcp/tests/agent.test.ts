import { describe, expect, it, vi } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js'
import type {
  AgentEvent,
  ApprovalRequest,
  FormRequest,
  RunOptions,
  TurnInput,
  TurnResult,
} from '@foreman-ts/core'
import type { ContractContext } from '@foreman-ts/core/contract'
import {
  CONTRACT,
  ScriptedAgent,
  agentContract,
  contractScript,
  contractTool,
} from '@foreman-ts/core/contract'
import { McpAgent, McpClient, agentMcpServer } from '../src/index.ts'
import type { McpConnectOptions } from '../src/index.ts'

/** A server whose tool asks for a city with a form elicitation, and gives the answer. */
function formServer(
  requestedSchema: ElicitRequestFormParams['requestedSchema'] = {
    type: 'object',
    properties: { city: { type: 'string' } },
  },
) {
  const server = new Server({ name: 'forms', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(CallToolRequestSchema, async () => {
    const answer = await server.elicitInput({
      mode: 'form',
      message: 'Which city?',
      requestedSchema,
    })
    return {
      content: [{ type: 'text', text: `${answer.action} ${JSON.stringify(answer.content)}` }],
    }
  })
  return server
}

/** An McpAgent on a server with one tool, over an in-memory transport. */
function agentOn(server: Server) {
  return new McpAgent({
    name: 'remote',
    tool: 'ask',
    connect: async options => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.connect(serverSide)
      return McpClient.connect(clientSide, undefined, options)
    },
  })
}

/** A server whose tool gives the result of `call`. */
function toolServer(call: () => Promise<CallToolResult> | CallToolResult) {
  const server = new Server({ name: 'plain', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(CallToolRequestSchema, call)
  return server
}

/** A scripted agent that keeps the signal of its last turn. */
class SignalAgent extends ScriptedAgent {
  signal: AbortSignal | undefined
  override run(input: TurnInput, options: RunOptions = {}) {
    this.signal = options.signal
    return super.run(input, options)
  }
}

/** An McpAgent on the MCP server of a scripted agent, over an in-memory transport. */
function servedAgent(served: ScriptedAgent) {
  const server = agentMcpServer(served, { toolName: 'ask' })
  const agent = new McpAgent({
    name: 'remote',
    tool: 'ask',
    connect: async (options: McpConnectOptions) => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.connect(serverSide)
      return McpClient.connect(clientSide, undefined, options)
    },
  })
  return { agent, server }
}

function contractSubject(context: ContractContext) {
  const served = new ScriptedAgent('served', [contractScript(context.scenario)], {
    tools: context.tools,
  })
  const { agent, server } = servedAgent(served)
  return {
    agent,
    received: () => served.received,
    dispose: async () => {
      await agent.close()
      await server.close()
    },
  }
}

async function collect(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = []
  for await (const event of stream) events.push(event)
  const done = events.at(-1)
  if (done?.type !== 'done') throw new Error('no done event')
  return { events, result: done.result satisfies TurnResult }
}

const prompt = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Hi' }] }

describe('McpAgent', () => {
  describe('the agent contract suite, on the MCP server of a scripted agent', () => {
    for (const c of agentContract({
      create: contractSubject,
      scenarios: ['text', 'history', 'error', 'cancel', 'approval'],
    }))
      it(c.name, c.run)
  })

  it('streams the text of the remote turn from the progress notifications', async () => {
    const { agent } = servedAgent(new ScriptedAgent('served', [contractScript('text')]))
    const { events, result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(events.flatMap(event => (event.type === 'text-delta' ? [event.text] : []))).toEqual([
      'Hello ',
      'from the agent.',
    ])
    expect(result.state).toBe('done')
    await agent.close()
  })

  it('maps an approval elicitation to the approve function, and the remote call runs', async () => {
    const served = new ScriptedAgent('served', [contractScript('approval')], {
      tools: [contractTool('ask')],
    })
    const { agent } = servedAgent(served)
    const asked: ApprovalRequest[] = []
    const { events, result } = await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        {
          approve: async request => {
            asked.push(request)
            return { approved: true }
          },
        },
      ),
    )
    expect(asked).toMatchObject([
      { toolCall: 'call-1', name: CONTRACT.toolName, arguments: CONTRACT.toolArguments },
    ])
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'machine', machine: 'tool-call', event: 'approve' }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'machine', machine: 'tool-call', event: 'succeed' }),
    )
    expect(result.state).toBe('done')
    await agent.close()
  })

  it('stops the remote turn when the signal aborts', async () => {
    const served = new SignalAgent('served', [contractScript('cancel')])
    const { agent } = servedAgent(served)
    const controller = new AbortController()
    const events: AgentEvent[] = []
    for await (const event of agent.run(
      { turnId: 't1', history: [prompt] },
      { signal: controller.signal },
    )) {
      events.push(event)
      if (event.type === 'text-delta') controller.abort()
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', result: { state: 'cancelled' } })
    await expect.poll(() => served.signal?.aborted).toBe(true)
    await agent.close()
  })

  it('makes a form elicitation a form step of the turn', async () => {
    const server = formServer()
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
    })
    const forms: FormRequest[] = []
    const { events, result } = await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        {
          form: async request => {
            forms.push(request)
            return { submitted: true, values: { city: 'Paris' } }
          },
        },
      ),
    )
    expect(forms).toMatchObject([{ prompt: 'Which city?', fields: ['city'] }])
    expect(events).toContainEqual(
      expect.objectContaining({ machine: 'turn', event: 'requestHuman', args: ['form'] }),
    )
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'accept {"city":"Paris"}' },
    ])
    await agent.close()
  })

  it('declines a form elicitation when the person does not submit it', async () => {
    const server = formServer()
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
    })
    const { result } = await collect(
      agent.run({ turnId: 't1', history: [prompt] }, { form: async () => ({ submitted: false }) }),
    )
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'decline undefined' },
    ])
    await agent.close()
  })

  it('gives a form elicitation to the elicit function of the config', async () => {
    const server = formServer()
    const forms: unknown[] = []
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
      elicit: async request => {
        forms.push(request)
        return { action: 'accept', content: { city: 'Paris' } }
      },
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(forms).toMatchObject([{ message: 'Which city?' }])
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'accept {"city":"Paris"}' },
    ])
    await agent.close()
  })

  it('keeps only the form values that an elicitation answer takes', async () => {
    const server = formServer({
      type: 'object',
      properties: {
        name: { type: 'string' },
        count: { type: 'number' },
        ok: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
      },
    })
    const agent = agentOn(server)
    const { result } = await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        {
          form: async () => ({
            submitted: true,
            values: {
              name: 'Ada',
              count: 2,
              ok: false,
              tags: ['a', 'b'],
              mixed: ['a', 1],
              nested: { a: 1 },
              none: null,
            },
          }),
        },
      ),
    )
    expect(result.messages.at(-1)?.message.content).toEqual([
      {
        type: 'text',
        text: 'accept {"name":"Ada","count":2,"ok":false,"tags":["a","b"]}',
      },
    ])
    await agent.close()
  })

  it('declines a form elicitation when the run has no form function', async () => {
    const agent = agentOn(formServer())
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'decline undefined' },
    ])
    await agent.close()
  })

  it('declines a URL elicitation, also when the run has a form function', async () => {
    const server = new Server({ name: 'urls', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(CallToolRequestSchema, async () => {
      const answer = await server.elicitInput({
        mode: 'url',
        message: 'Open the page.',
        url: 'https://example.com/auth',
        elicitationId: 'e1',
      })
      return { content: [{ type: 'text', text: answer.action }] }
    })
    const agent = agentOn(server)
    let asked = 0
    const { result } = await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        {
          form: async () => {
            asked += 1
            return { submitted: true, values: {} }
          },
        },
      ),
    )
    expect(asked).toBe(0)
    expect(result.messages.at(-1)?.message.content).toEqual([{ type: 'text', text: 'decline' }])
    await agent.close()
  })

  it('ends a turn in error with the text of a failed remote call', async () => {
    const agent = agentOn(
      toolServer(() => ({ isError: true, content: [{ type: 'text', text: 'The tool broke.' }] })),
    )
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(result).toMatchObject({ state: 'error', error: 'The tool broke.' })
    await agent.close()
  })

  it('gives a default error when the failed remote call has no text', async () => {
    const agent = agentOn(toolServer(() => ({ isError: true, content: [] })))
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(result).toMatchObject({ state: 'error', error: 'The remote agent failed.' })
    await agent.close()
  })

  it('gives the text of the result when the remote call sent no progress', async () => {
    const agent = agentOn(toolServer(() => ({ content: [{ type: 'text', text: 'All at once.' }] })))
    const { events, result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(events.flatMap(event => (event.type === 'text-delta' ? [event.text] : []))).toEqual([
      'All at once.',
    ])
    expect(result.state).toBe('done')
    await agent.close()
  })

  it('ends a turn in error when the remote call fails in the protocol', async () => {
    const agent = agentOn(
      toolServer(() => {
        throw new Error('No way.')
      }),
    )
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }))
    expect(result.state).toBe('error')
    expect(result.error).toContain('The MCP tool ask failed')
    await agent.close()
  })

  it('does not run the remote call when the person denies the approval', async () => {
    const ran: string[] = []
    const tool = contractTool('ask')
    const served = new ScriptedAgent('served', [contractScript('approval')], {
      tools: [
        {
          ...tool,
          run: (...args) => {
            ran.push(tool.name)
            return tool.run(...args)
          },
        },
      ],
    })
    const { agent } = servedAgent(served)
    const { events, result } = await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        { approve: async () => ({ approved: false, reason: 'no' }) },
      ),
    )
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'machine', machine: 'tool-call', event: 'succeed' }),
    )
    expect(result.state).toBe('done')
    expect(result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: CONTRACT.deniedText },
    ])
    expect(ran).toEqual([])
    await agent.close()
  })

  it('numbers the forms of a turn', async () => {
    const server = toolServer(async () => {
      for (const message of ['First?', 'Second?'])
        await server.elicitInput({
          mode: 'form',
          message,
          requestedSchema: { type: 'object', properties: {} },
        })
      return { content: [{ type: 'text', text: 'Done.' }] }
    })
    const agent = agentOn(server)
    const ids: string[] = []
    await collect(
      agent.run(
        { turnId: 't1', history: [prompt] },
        {
          form: async request => {
            ids.push(request.id)
            return { submitted: false }
          },
        },
      ),
    )
    expect(ids).toEqual(['t1-form-1', 't1-form-2'])
    await agent.close()
  })

  it('declines an elicitation when two turns run, because it cannot know the turn', async () => {
    const waits: (() => void)[] = []
    const server = toolServer(async () => {
      await new Promise<void>(resolve => waits.push(resolve))
      const answer = await server.elicitInput({
        mode: 'form',
        message: 'Name?',
        requestedSchema: { type: 'object', properties: {} },
      })
      return { content: [{ type: 'text', text: answer.action }] }
    })
    const agent = agentOn(server)
    const asked: string[] = []
    const form = (turnId: string) => ({
      form: async () => {
        asked.push(turnId)
        return { submitted: true as const, values: {} }
      },
    })
    const run = (turnId: string) => collect(agent.run({ turnId, history: [prompt] }, form(turnId)))
    const turns = [run('t1'), run('t2')]
    await expect.poll(() => waits.length).toBe(2)
    waits[0]()
    expect((await turns[0]).result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'decline' },
    ])
    expect(asked).toEqual([])
    // The second turn is alone now, so it gets its elicitation.
    waits[1]()
    expect((await turns[1]).result.messages.at(-1)?.message.content).toEqual([
      { type: 'text', text: 'accept' },
    ])
    expect(asked).toEqual(['t2'])
    await agent.close()
  })

  /** A server that asks for a name in each call, and keeps the answers. */
  function askingServer() {
    const answers: string[] = []
    const server = toolServer(async () => {
      const answer = await server.elicitInput({
        mode: 'form',
        message: 'Name?',
        requestedSchema: { type: 'object', properties: {} },
      })
      answers.push(answer.action)
      return { content: [{ type: 'text', text: answer.action }] }
    })
    return { server, answers }
  }

  const accept: RunOptions = { form: async () => ({ submitted: true, values: {} }) }

  it('answers an elicitation when the turn fails before the person answers', async () => {
    const { server, answers } = askingServer()
    const agent = agentOn(server)
    const form = () => Promise.reject(new Error('The form is broken.'))
    const { result } = await collect(agent.run({ turnId: 't1', history: [prompt] }, { form }))
    expect(result.error).toBe('The form is broken.')
    await expect.poll(() => answers).toEqual(['cancel'])
    await agent.close()
  })

  it('gives the elicitations to the next turn after a reader stopped early', async () => {
    const { server, answers } = askingServer()
    const agent = agentOn(server)
    for await (const event of agent.run({ turnId: 't1', history: [prompt] }, accept))
      if (event.type === 'form') break
    await expect.poll(() => answers).toEqual(['cancel'])
    await new Promise(resolve => setTimeout(resolve, 5))
    await collect(agent.run({ turnId: 't2', history: [prompt] }, accept))
    expect(answers).toEqual(['cancel', 'accept'])
    await agent.close()
  })

  it('gives no elicitation of a turn that failed to the turn after it', async () => {
    const asks: (() => void)[] = []
    const answers: string[] = []
    const server = toolServer(async () => {
      const number = asks.length
      const ask = async () => {
        const answer = await server.elicitInput({
          mode: 'form',
          message: 'Name?',
          requestedSchema: { type: 'object', properties: {} },
        })
        answers.push(`${number} ${answer.action}`)
      }
      const again = new Promise<void>(resolve => asks.push(resolve))
      if (number === 0) await ask()
      await again
      await ask()
      return { content: [] }
    })
    const agent = agentOn(server)
    const form = () => Promise.reject(new Error('The form is broken.'))
    await collect(agent.run({ turnId: 't1', history: [prompt] }, { form }))
    const asked: string[] = []
    const second = collect(
      agent.run(
        { turnId: 't2', history: [prompt] },
        {
          form: async request => {
            asked.push(request.turnId)
            return { submitted: true, values: {} }
          },
        },
      ),
    )
    await expect.poll(() => asks.length).toBe(2)
    asks[0]()
    await expect.poll(() => answers).toEqual(['0 cancel', '0 decline'])
    expect(asked).toEqual([])
    asks[1]()
    await second
    expect(asked).toEqual(['t2'])
    await agent.close()
  })

  it('waits longer than one minute for a person', async () => {
    vi.useFakeTimers()
    try {
      const served = new ScriptedAgent('served', [contractScript('approval')], {
        tools: [contractTool('ask')],
      })
      const { agent } = servedAgent(served)
      const approve = () =>
        new Promise<{ approved: true }>(resolve =>
          setTimeout(() => resolve({ approved: true }), 10 * 60_000),
        )
      const turn = collect(agent.run({ turnId: 't1', history: [prompt] }, { approve }))
      await vi.advanceTimersByTimeAsync(11 * 60_000)
      expect((await turn).result.state).toBe('done')
      await agent.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('connects again after the server closed the connection', async () => {
    let connections = 0
    let server = toolServer(() => ({ content: [] }))
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        connections += 1
        server = toolServer(() => ({ content: [{ type: 'text', text: `C${connections}` }] }))
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
    })
    const run = async (turnId: string) =>
      (await collect(agent.run({ turnId, history: [prompt] }))).result
    expect((await run('t1')).state).toBe('done')
    await server.close()
    expect((await run('t2')).error).toContain('Not connected')
    const third = await run('t3')
    expect(third.state).toBe('done')
    expect(third.messages.at(-1)?.message.content).toEqual([{ type: 'text', text: 'C2' }])
    await agent.close()
  })

  // The texts of a closed connection, with and without the code of the SDK, from the tool.
  const closed = 'Connection closed'
  it.each([
    [-32000, closed],
    [-32000, `MCP error -32000: ${closed}`],
    [-32000, `The printer: ${closed}`],
    [-32603, closed],
    [-32603, `MCP error -32000: ${closed}`],
    [-32603, `The MCP tool ask failed: MCP error -32000: ${closed}`],
    [-32603, 'Not connected'],
    [-32603, 'The MCP tool ask failed: Not connected'],
    [-32000, 'Not connected'],
    [-32603, 'The printer: Not connected'],
    [-32603, 'Connection closed by the database.'],
    [-32603, ''],
  ])('keeps the connection after the tool error %s "%s"', async (code, message) => {
    let connections = 0
    let calls = 0
    let finish = () => {}
    const server = toolServer(() => {
      calls += 1
      if (calls === 2) throw Object.assign(new Error(message), { code })
      return new Promise(resolve => {
        finish = () => resolve({ content: [{ type: 'text', text: 'Done.' }] })
      })
    })
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        connections += 1
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
    })
    const run = async (turnId: string) =>
      (await collect(agent.run({ turnId, history: [prompt] }))).result
    const other = run('t1')
    await expect.poll(() => calls).toBe(1)
    const failed = await run('t2')
    expect(failed.state).toBe('error')
    expect(failed.error).toContain(`The MCP tool ask failed: MCP error ${code}: ${message}`)
    finish()
    expect((await other).state).toBe('done')
    const next = run('t3')
    await expect.poll(() => calls).toBe(3)
    finish()
    expect((await next).state).toBe('done')
    expect(connections).toBe(1)
    await agent.close()
  })

  it('connects again after the connection closed during a call', async () => {
    const servers: ReturnType<typeof toolServer>[] = []
    const agent = new McpAgent({
      name: 'remote',
      tool: 'ask',
      connect: async options => {
        const first = servers.length === 0
        const server = toolServer(() =>
          first ? new Promise(() => {}) : { content: [{ type: 'text', text: 'Done.' }] },
        )
        servers.push(server)
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        return McpClient.connect(clientSide, undefined, options)
      },
    })
    const turns = ['t1', 't2'].map(turnId => collect(agent.run({ turnId, history: [prompt] })))
    await new Promise(resolve => setTimeout(resolve, 20))
    await servers[0].close()
    for (const { result } of await Promise.all(turns))
      expect(result.error).toBe(`The MCP tool ask failed: MCP error -32000: ${closed}`)
    const { result } = await collect(agent.run({ turnId: 't3', history: [prompt] }))
    expect(result.state).toBe('done')
    expect(servers.length).toBe(2)
    await agent.close()
  })
})

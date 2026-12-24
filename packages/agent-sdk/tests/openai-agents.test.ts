import { describe, expect, it } from 'vitest'
import { Agent, Runner, tool } from '@openai/agents'
import type {
  AgentInputItem,
  Model,
  ModelRequest,
  ModelResponse,
  StreamEvent,
} from '@openai/agents'
import type { ProviderMessage } from '@foreman-ts/protocol'
import type { AgentEvent, TurnResult } from '@foreman-ts/core'
import type { ContractContext, ContractSubject } from '@foreman-ts/core/contract'
import { CONTRACT, agentContract, contractTool } from '@foreman-ts/core/contract'
import { OpenAIAgentsAgent, toAgentInputItems } from '../src/openai-agents.ts'

const usage = { requests: 1, inputTokens: 12, outputTokens: 5, totalTokens: 17 }

/** The stream events of a text answer, in the documented order of the protocol. */
function textAnswer(text: string, id: string): StreamEvent[] {
  return [
    { type: 'response_started' },
    ...(text.match(/\s*\S+/g) ?? []).map((delta): StreamEvent => ({
      type: 'output_text_delta',
      delta,
    })),
    {
      type: 'response_done',
      response: {
        id,
        usage,
        output: [
          {
            type: 'message',
            id: `${id}-msg`,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text }],
          },
        ],
      },
    },
  ]
}

const callAnswer: StreamEvent[] = [
  { type: 'response_started' },
  {
    type: 'response_done',
    response: {
      id: 'resp-1',
      usage,
      output: [
        {
          type: 'function_call',
          id: 'fc-1',
          callId: 'call-1',
          name: CONTRACT.toolName,
          status: 'completed',
          arguments: JSON.stringify(CONTRACT.toolArguments),
        },
      ],
    },
  },
]

/** A model that plays one answer for each request, and keeps each request. */
class FakeModel implements Model {
  readonly requests: ModelRequest[] = []
  #answers: (StreamEvent[] | 'error' | 'hold')[]

  constructor(answers: (StreamEvent[] | 'error' | 'hold')[]) {
    this.#answers = answers
  }

  async getResponse(): Promise<ModelResponse> {
    throw new Error('FakeModel: only streamed responses')
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request)
    const answer = this.#answers.shift()
    if (answer === undefined) throw new Error('FakeModel: no answer')
    if (answer === 'error') throw new Error(CONTRACT.error)
    if (answer === 'hold') {
      yield { type: 'response_started' }
      yield { type: 'output_text_delta', delta: CONTRACT.cancelText }
      await new Promise((_resolve, reject) =>
        request.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      )
      return
    }
    for (const event of answer) {
      await Promise.resolve()
      yield event
    }
  }
}

const lookup = tool({
  name: CONTRACT.toolName,
  description: 'Finds a fact about a subject.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
  strict: true,
  execute: async () => CONTRACT.toolResult,
})

function answers(context: ContractContext): (StreamEvent[] | 'error' | 'hold')[] {
  switch (context.scenario) {
    case 'text':
      return [textAnswer(CONTRACT.text, 'resp-1')]
    case 'history':
      return [textAnswer(CONTRACT.historyText, 'resp-1')]
    case 'tool':
      return [callAnswer, textAnswer(CONTRACT.toolText, 'resp-2')]
    case 'error':
      return ['error']
    default:
      return ['hold']
  }
}

/** The user texts of the input of each request. */
function userTexts(model: FakeModel): string[] {
  return model.requests.flatMap(request =>
    typeof request.input === 'string'
      ? [request.input]
      : request.input.flatMap(item =>
          'role' in item && item.role === 'user' && typeof item.content === 'string'
            ? [item.content]
            : [],
        ),
  )
}

const runner = new Runner({ tracingDisabled: true })

function subject(context: ContractContext): ContractSubject {
  const model = new FakeModel(answers(context))
  const agent = new OpenAIAgentsAgent({
    name: 'openai-agents',
    agent: new Agent({ name: 'helper', instructions: 'Help.', model, tools: [lookup] }),
    runner,
  })
  return { agent, received: () => userTexts(model) }
}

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

/** An SDK agent with no tools of its own: the adapter gives it the Foreman tools. */
function foremanSubject(context: ContractContext): ContractSubject {
  const model = new FakeModel(
    context.scenario === 'approval'
      ? [callAnswer, textAnswer(CONTRACT.deniedText, 'resp-2')]
      : answers(context),
  )
  const agent = new OpenAIAgentsAgent({
    name: 'openai-agents',
    agent: new Agent({ name: 'helper', instructions: 'Help.', model }),
    runner,
    tools: context.tools,
  })
  return { agent, received: () => userTexts(model) }
}

describe('OpenAIAgentsAgent', () => {
  describe('the agent contract suite', () => {
    for (const c of agentContract({ create: subject })) it(c.name, c.run)
  })

  describe('the agent contract suite, with Foreman tools', () => {
    for (const c of agentContract({
      create: foremanSubject,
      scenarios: ['text', 'tool', 'approval', 'cancel'],
    }))
      it(c.name, c.run)
  })

  it('gives the Foreman tools to the SDK agent, and the model gets their results', async () => {
    const model = new FakeModel([callAnswer, textAnswer('Done.', 'resp-2')])
    const agent = new OpenAIAgentsAgent({
      name: 'openai-agents',
      agent: new Agent({ name: 'helper', model }),
      runner,
      tools: [{ ...contractTool(), run: () => 'From Foreman.' }],
    })
    const { events } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(model.requests[0].tools.map(t => t.name)).toEqual([CONTRACT.toolName])
    expect(JSON.stringify(model.requests[1].input)).toContain('From Foreman.')
    expect(events.filter(e => e.type === 'tool-call')).toEqual([
      expect.objectContaining({ toolCall: 'call-1', name: CONTRACT.toolName }),
    ])
  })

  it('gives the usage of each response', async () => {
    const model = new FakeModel([callAnswer, textAnswer('Done.', 'resp-2')])
    const agent = new OpenAIAgentsAgent({
      name: 'openai-agents',
      agent: new Agent({ name: 'helper', model, tools: [lookup] }),
      runner,
    })
    const { result } = await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))
    expect(result.usage).toMatchObject({ inputTokens: 24, outputTokens: 10 })
  })
})

describe('the events of a run', () => {
  /** Runs one turn on a runner that streams these run items, with the Foreman tool `lookup`. */
  async function play(...items: [name: string, item: object][]) {
    const events = items.map(([name, item]) => ({ type: 'run_item_stream_event', name, item }))
    const run = async () => ({
      async *[Symbol.asyncIterator]() {
        yield* events
      },
      completed: Promise.resolve(),
      error: null,
    })
    const agent = new OpenAIAgentsAgent({
      name: 'openai-agents',
      agent: new Agent({ name: 'helper' }),
      runner: { run } as unknown as Runner,
      tools: [contractTool()],
    })
    return (await collect(agent.run({ turnId: 't1', history: [user('Hi')] }))).events
  }
  const called = (rawItem: object) => ({ type: 'tool_call_item', rawItem })
  const output = (rawItem: object, value: unknown) => ({
    type: 'tool_call_output_item',
    rawItem,
    output: value,
  })

  it('gives a function call of the SDK agent and its output, and no other item', async () => {
    const call = { type: 'function_call', callId: 'c1', name: 'search', arguments: '{"q":1}' }
    const local = { ...call, callId: 'c2', name: CONTRACT.toolName }
    const result = { type: 'function_call_result', callId: 'c1' }
    const events = await play(
      ['message_output_created', called({ ...call, callId: 'c7' })],
      ['tool_called', { type: 'message_output_item', rawItem: { ...call, callId: 'c8' } }],
      ['tool_called', called({ type: 'hosted_tool_call', callId: 'c9', name: 'web' })],
      ['tool_called', called(local)],
      ['tool_called', called(call)],
      ['message_output_created', output(result, 'early')],
      ['tool_output', { type: 'message_output_item', rawItem: result, output: 'other' }],
      ['tool_output', output({ ...result, type: 'computer_call_result' }, 'screen')],
      ['tool_output', output(result, { found: 2 })],
    )
    expect(
      events.flatMap(e => (e.type === 'tool-call' ? [[e.toolCall, e.arguments]] : [])),
    ).toEqual([['c1', { q: 1 }]])
    expect(
      events.flatMap(e => (e.type === 'tool-result' && e.outcome.ok ? [e.outcome.value] : [])),
    ).toEqual([{ found: 2 }])
  })
})

describe('toAgentInputItems', () => {
  it('maps text, tool calls and tool results', () => {
    const items: AgentInputItem[] = toAgentInputItems([
      user('Hi'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Look.' },
          { type: 'tool-call', id: 'c1', name: 'lookup', arguments: { q: 1 } },
        ],
      },
      { role: 'user', content: [{ type: 'tool-result', id: 'c1', result: 'ok' }] },
    ])
    expect(items).toEqual([
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Look.' }],
      },
      {
        type: 'function_call',
        callId: 'c1',
        name: 'lookup',
        arguments: '{"q":1}',
        status: 'completed',
      },
      {
        type: 'function_call_result',
        callId: 'c1',
        name: 'lookup',
        status: 'completed',
        output: 'ok',
      },
    ])
  })
})

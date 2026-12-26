import { describe, expect, it } from 'vitest'
import { LoopAgent } from '@foreman-ts/core'
import type { Agent } from '@foreman-ts/core'
import type { JsonObject } from '@foreman-ts/protocol'
import { FakeProvider } from '@foreman-ts/test-support'
import {
  RECORDING_FORMAT,
  ReplayProvider,
  check,
  formatReport,
  maxCostUsd,
  maxInputTokens,
  maxOutputTokens,
  maxSteps,
  runEvals,
  textContains,
  textExcludes,
  toolCalled,
  toolNotCalled,
  turnState,
} from '../src/index.ts'
import type { EvalCase, Recording } from '../src/index.ts'

const addTool = {
  name: 'add',
  description: 'Adds two numbers.',
  inputSchema: { type: 'object' },
  run: (args: Record<string, unknown>) => String(Number(args.a) + Number(args.b)),
}

/** A clock that moves 10 ms on each call. */
function ticking() {
  let now = 0
  return () => (now += 10)
}

describe('runEvals', () => {
  it('runs each case on a provider and checks the result', async () => {
    const provider = new FakeProvider([
      [
        { type: 'tool-call', id: 'c1', name: 'add', arguments: { a: 2, b: 3 } },
        { type: 'usage', inputTokens: 100, outputTokens: 10 },
        { type: 'finish', reason: 'tool-use' },
      ],
      FakeProvider.text('The sum is 5.', { usage: { inputTokens: 150, outputTokens: 8 } }),
    ])
    const cases: EvalCase[] = [
      {
        name: 'adds',
        input: 'What is 2 + 3?',
        checks: [
          textContains('5'),
          toolCalled('add', { a: 2 }),
          toolNotCalled('remove'),
          turnState('done'),
          maxSteps(2),
          maxInputTokens(250),
          maxOutputTokens(18),
          maxCostUsd(0.01),
        ],
      },
    ]
    const report = await runEvals({
      provider,
      model: 'm',
      config: { tools: [addTool], price: { input: 1, output: 10 } },
      cases,
      now: ticking(),
    })
    expect(report.pass).toBe(true)
    expect(report.passed).toBe(1)
    expect(report.failed).toBe(0)
    const [only] = report.cases
    expect(only).toMatchObject({
      name: 'adds',
      pass: true,
      text: 'The sum is 5.',
      toolCalls: [{ id: 'c1', name: 'add', arguments: { a: 2, b: 3 } }],
      state: 'done',
      steps: 2,
      usage: { inputTokens: 250, outputTokens: 18 },
      durationMs: 10,
      error: null,
    })
    expect(only?.costUsd).toBeCloseTo((250 + 180) / 1e6, 12)
    expect(only?.checks.map(result => result.name)).toEqual([
      'text contains "5"',
      'tool add called',
      'tool remove not called',
      'state is done',
      'at most 2 steps',
      'at most 250 input tokens',
      'at most 18 output tokens',
      'cost at most 0.01 USD',
    ])
    expect(report.usage).toEqual({
      inputTokens: 250,
      outputTokens: 18,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(report.costUsd).toBeCloseTo(430 / 1e6, 12)
  })

  it('gives the message of each check that fails', async () => {
    const provider = new FakeProvider([
      FakeProvider.text('No idea.', { usage: { inputTokens: 500, outputTokens: 50 } }),
    ])
    const report = await runEvals({
      provider,
      model: 'm',
      config: { price: { input: 1, output: 1 } },
      cases: [
        {
          name: 'fails',
          input: 'What is 2 + 3?',
          checks: [
            textContains(/\b5\b/),
            textExcludes('idea'),
            toolCalled('add'),
            maxInputTokens(100),
            maxOutputTokens(10),
            maxCostUsd(0.0001),
          ],
        },
      ],
    })
    expect(report.pass).toBe(false)
    expect(report.failed).toBe(1)
    expect(report.cases[0]?.checks.filter(result => !result.pass)).toEqual([
      { name: 'text contains /\\b5\\b/', pass: false, message: 'The text is "No idea.".' },
      { name: 'text does not contain "idea"', pass: false, message: 'The text is "No idea.".' },
      { name: 'tool add called', pass: false, message: 'The tools called: none.' },
      { name: 'at most 100 input tokens', pass: false, message: 'The turn used 500 input tokens.' },
      { name: 'at most 10 output tokens', pass: false, message: 'The turn used 50 output tokens.' },
      { name: 'cost at most 0.0001 USD', pass: false, message: 'The turn cost 0.00055 USD.' },
    ])
  })

  it('checks the arguments of a tool call', async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall('add', { a: 1, b: 1 }),
      FakeProvider.text('2'),
    ])
    const report = await runEvals({
      provider,
      model: 'm',
      config: { tools: [addTool] },
      cases: [{ name: 'args', input: '1 + 1?', checks: [toolCalled('add', { a: 9 })] }],
    })
    expect(report.cases[0]?.checks[0]).toEqual({
      name: 'tool add called',
      pass: false,
      message: 'The tools called: add {"a":1,"b":1}.',
    })
  })

  it('runs each case on its own agent', async () => {
    const seen: string[] = []
    const agentFor = (evalCase: EvalCase): Agent => {
      seen.push(evalCase.name)
      return new LoopAgent({
        name: 'echo',
        provider: new FakeProvider([FakeProvider.text(`answer of ${evalCase.name}`)]),
        model: 'm',
      })
    }
    const report = await runEvals({
      agent: agentFor,
      cases: [
        { name: 'a', input: 'x', checks: [textContains('answer of a')] },
        { name: 'b', input: 'y', checks: [textContains('answer of b')] },
      ],
    })
    expect(seen).toEqual(['a', 'b'])
    expect(report.passed).toBe(2)
  })

  it('gives the full history of a case to the agent', async () => {
    const provider = new FakeProvider([FakeProvider.text('ok')])
    await runEvals({
      provider,
      model: 'm',
      cases: [
        {
          name: 'history',
          input: [
            { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
            { role: 'user', content: [{ type: 'text', text: 'Bye' }] },
          ],
          checks: [],
        },
      ],
    })
    expect(provider.requests[0]?.messages).toHaveLength(3)
  })

  it('reports a case whose agent fails', async () => {
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.error('The model is down.')]),
      model: 'm',
      cases: [{ name: 'down', input: 'x', checks: [turnState('done')] }],
    })
    expect(report.cases[0]).toMatchObject({
      pass: false,
      state: 'error',
      error: 'The model is down.',
      checks: [{ name: 'state is done', pass: false, message: 'The state is error.' }],
    })
  })

  it('reports a case whose agent throws, and runs the next case', async () => {
    const broken: Agent = {
      name: 'broken',
      run() {
        throw new Error('No agent.')
      },
    }
    const report = await runEvals({
      agent: broken,
      cases: [
        { name: 'one', input: 'x', checks: [] },
        { name: 'two', input: 'x', checks: [] },
      ],
    })
    expect(report.cases.map(result => [result.name, result.pass, result.error])).toEqual([
      ['one', false, 'No agent.'],
      ['two', false, 'No agent.'],
    ])
  })

  it('gives the same answer each time for a pattern with the flag g', async () => {
    const contains = textContains(/sunny/g)
    const excludes = textExcludes(/rain/g)
    const report = await runEvals({
      provider: new FakeProvider(['a', 'b', 'c'].map(() => FakeProvider.text('It is sunny.'))),
      model: 'm',
      cases: ['a', 'b', 'c'].map(name => ({ name, input: 'x', checks: [contains, excludes] })),
    })
    expect(report.cases.map(result => result.pass)).toEqual([true, true, true])
  })

  it('reports a check that throws, and runs the next checks and cases', async () => {
    const throws = check('broken', () => {
      throw new Error('No network.')
    })
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('A'), FakeProvider.text('B')]),
      model: 'm',
      cases: [
        { name: 'one', input: 'x', checks: [throws, textContains('A')] },
        { name: 'two', input: 'x', checks: [textContains('B')] },
      ],
    })
    expect(report.cases[0].checks).toEqual([
      { name: 'broken', pass: false, message: 'The check threw an error: No network.' },
      { name: 'text contains "A"', pass: true, message: '' },
    ])
    expect(report.cases[1].pass).toBe(true)
  })

  it('compares each kind of argument', async () => {
    const args = { list: [1, { a: 1, b: 2 }], none: null, text: 'x' }
    const same: JsonObject[] = [{}, { none: null }, { list: [1, { a: 1 }] }, { text: 'x' }]
    const other: JsonObject[] = [
      { list: [1] },
      { list: [1, 2] },
      { list: { 0: 1 } },
      { text: ['x'] },
      { text: {} },
      { none: {} },
      { none: [] },
      { list: {} },
      { list: [1, null] },
      { absent: null },
    ]
    const report = await runEvals({
      provider: new FakeProvider([
        FakeProvider.toolCall('search', args),
        FakeProvider.text('Done.'),
      ]),
      model: 'm',
      config: { tools: [{ ...addTool, name: 'search', run: () => 'ok' }] },
      cases: [
        {
          name: 'arguments',
          input: 'x',
          checks: [...same, ...other].map(expected => toolCalled('search', expected)),
        },
      ],
    })
    expect(report.cases[0].checks.map(result => result.pass)).toEqual([
      ...same.map(() => true),
      ...other.map(() => false),
    ])
  })

  it('takes a custom check', async () => {
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('Short.')]),
      model: 'm',
      cases: [
        {
          name: 'custom',
          input: 'x',
          checks: [
            check('short answer', run =>
              run.text.length < 10 ? true : `The text has ${run.text.length} characters.`,
            ),
            check('never', () => 'It fails.'),
          ],
        },
      ],
    })
    expect(report.cases[0]?.checks).toEqual([
      { name: 'short answer', pass: true, message: '' },
      { name: 'never', pass: false, message: 'It fails.' },
    ])
  })

  it('runs a case again from a recording with no network', async () => {
    const recording: Recording = {
      format: RECORDING_FORMAT,
      version: 1,
      name: 'weather',
      recordedAt: '2026-12-04T10:00:00.000Z',
      exchanges: [
        {
          provider: 'anthropic',
          request: { model: 'claude-opus-5-5', messages: [] },
          chunks: FakeProvider.text('It is sunny.', {
            usage: { inputTokens: 1000, outputTokens: 100 },
          }),
        },
      ],
      events: [],
    }
    const report = await runEvals({
      provider: new ReplayProvider(recording),
      model: 'claude-opus-5-5',
      cases: [{ name: 'weather', input: 'Weather?', checks: [textContains('sunny')] }],
    })
    expect(report.pass).toBe(true)
    expect(report.costUsd).toBeCloseTo((1000 * 4 + 100 * 20) / 1e6, 12)
  })
})

describe('formatReport', () => {
  it('gives one line for each case, the failed checks, and the totals', async () => {
    const report = await runEvals({
      provider: new FakeProvider([
        FakeProvider.text('5', { usage: { inputTokens: 10, outputTokens: 1 } }),
        FakeProvider.text('7', { usage: { inputTokens: 10, outputTokens: 1 } }),
      ]),
      model: 'm',
      config: { price: { input: 1000, output: 1000 } },
      cases: [
        { name: 'five', input: 'x', checks: [textContains('5')] },
        { name: 'six', input: 'y', checks: [textContains('6')] },
      ],
      now: ticking(),
    })
    expect(formatReport(report)).toBe(
      [
        'PASS five (1 check, 10 in / 1 out tokens, 0.011000 USD, 10 ms)',
        'FAIL six (1 check, 10 in / 1 out tokens, 0.011000 USD, 10 ms)',
        '  - text contains "6": The text is "7".',
        '',
        '1 of 2 cases passed. 20 in / 2 out tokens, 0.022000 USD, 20 ms.',
      ].join('\n'),
    )
  })
})

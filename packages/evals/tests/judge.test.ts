import { describe, expect, it } from 'vitest'
import { FakeProvider } from '@foreman-ts/test-support'
import { check, llmJudge, runEval, runEvals } from '../src/index.ts'
import type { EvalConfig } from '../src/index.ts'

const ticking = () => {
  let now = 0
  return () => (now += 10)
}

describe('llmJudge', () => {
  it('asks the judge model with the rubric, the question and the answer, and reads its verdict', async () => {
    const judge = new FakeProvider([
      FakeProvider.text('{"pass": true, "reason": "It names the capital."}', {
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
    ])
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('Paris.')]),
      model: 'fake',
      now: ticking(),
      cases: [
        {
          name: 'capital',
          input: 'What is the capital of France?',
          checks: [
            llmJudge({
              provider: judge,
              model: 'judge-model',
              rubric: 'The answer names Paris.',
              price: { input: 2, output: 8 },
            }),
          ],
        },
      ],
    })
    expect(report.cases[0].checks).toEqual([
      { name: 'judge: The answer names Paris.', pass: true, message: '', costUsd: 2 },
    ])
    expect(report.pass).toBe(true)
    expect(report.costUsd).toBe(0)
    expect(report.judgeCostUsd).toBe(2)
    const request = judge.requests[0]
    expect(request.model).toBe('judge-model')
    expect(request.temperature).toBe(0)
    const prompt = JSON.stringify(request.messages)
    expect(prompt).toContain('The answer names Paris.')
    expect(prompt).toContain('What is the capital of France?')
    expect(prompt).toContain('Paris.')
  })

  it('fails the check with the reason of the judge', async () => {
    const judge = new FakeProvider([
      FakeProvider.text('Verdict: ```json\n{"pass": false, "reason": "It names Lyon."}\n```'),
    ])
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('Lyon.')]),
      model: 'fake',
      cases: [
        {
          name: 'capital',
          input: 'Capital?',
          checks: [llmJudge({ provider: judge, model: 'j', rubric: 'Names Paris.' })],
        },
      ],
    })
    expect(report.cases[0].checks[0]).toMatchObject({
      pass: false,
      message: 'The judge says: It names Lyon.',
    })
  })

  it('fails the check when the judge gives no verdict or an error', async () => {
    const judge = new FakeProvider([
      FakeProvider.text('I think so.'),
      FakeProvider.error('Overloaded'),
    ])
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('A'), FakeProvider.text('B')]),
      model: 'fake',
      cases: ['one', 'two'].map(name => ({
        name,
        input: 'Q',
        checks: [llmJudge({ provider: judge, model: 'j', rubric: 'R' })],
      })),
    })
    expect(report.cases.map(c => c.checks[0].message)).toEqual([
      'The judge gave no verdict: "I think so."',
      'The judge failed: Overloaded',
    ])
  })

  /** The first check of a case that a judge with this answer tests. */
  async function judged(answer: string, options: Partial<Parameters<typeof llmJudge>[0]> = {}) {
    const usage = { inputTokens: 1_000_000, outputTokens: 0 }
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('A')]),
      model: 'fake',
      cases: [
        {
          name: 'one',
          input: 'Q',
          checks: [
            llmJudge({
              provider: new FakeProvider([FakeProvider.text(answer, { usage })]),
              model: 'j',
              rubric: 'R',
              ...options,
            }),
          ],
        },
      ],
    })
    return report.cases[0].checks[0]
  }

  it('finds the verdict when the text around it has braces', async () => {
    expect(await judged('The set {a}: {"pass": true, "reason": "ok"} for {x}.')).toMatchObject({
      pass: true,
    })
    expect(await judged('{"pass": false, "reason": "The code {} is empty."}')).toMatchObject({
      message: 'The judge says: The code {} is empty.',
    })
  })

  it('takes no verdict when the judge quotes a different one', async () => {
    for (const answer of [
      'The answer says {"pass": true}. {"pass": false, "reason": "It only claims it."}',
      'The answer says {"pass": true}. {"pass": false, "reason": "The code {} is empty."}',
    ])
      expect(await judged(answer)).toMatchObject({
        pass: false,
        message: expect.stringContaining('gave no verdict'),
      })
    expect(await judged('It says {"pass": true}. {"pass": true, "reason": "ok"}')).toMatchObject({
      pass: true,
    })
  })

  it('finds a verdict with braces in its reason after other braces', async () => {
    const answer = String.raw`The set {a}, 5" and {"x": {}}: {"pass": false, "reason": "A \"{\" is open."}`
    expect((await judged(answer)).message).toBe('The judge says: A "{" is open.')
  })

  it('takes no verdict from JSON with no boolean pass, and a verdict with no reason', async () => {
    expect((await judged('{"pass": "yes"}')).message).toContain('gave no verdict')
    expect((await judged('{ not json }')).message).toContain('gave no verdict')
    expect((await judged('{"pass": false, "reason": 3}')).message).toBe('The judge says: ')
  })

  it('has the name of the options, and no cost with no price', async () => {
    expect(await judged('{"pass": true}', { name: 'quality' })).toMatchObject({
      name: 'quality',
      costUsd: 0,
    })
    const free = await judged('{"pass": true}', { model: 'claude-opus-5-5', price: null })
    expect(free.costUsd).toBe(0)
    const known = await judged('{"pass": true}', { model: 'claude-opus-5-5' })
    expect(known.costUsd).toBeGreaterThan(0)
  })

  it('runs an async check of your own', async () => {
    const report = await runEvals({
      provider: new FakeProvider([FakeProvider.text('ok')]),
      model: 'fake',
      cases: [
        {
          name: 'a',
          input: 'Q',
          checks: [check('later', async run => (run.text === 'ok' ? true : 'no'))],
        },
      ],
    })
    expect(report.pass).toBe(true)
  })
})

describe('runEval', () => {
  it('runs a config of plain data: cases with check specs, and a judge', async () => {
    const config: EvalConfig = {
      provider: new FakeProvider([
        FakeProvider.toolCall('lookup', { query: 'tea' }, 'c1'),
        FakeProvider.text('Green tea.'),
      ]),
      model: 'fake',
      config: {
        tools: [
          {
            name: 'lookup',
            description: 'Finds a fact.',
            inputSchema: { type: 'object' },
            approval: 'ask',
            run: () => 'green',
          },
        ],
      },
      judge: {
        provider: new FakeProvider([FakeProvider.text('{"pass":true,"reason":"ok"}')]),
        model: 'judge',
      },
      cases: [
        {
          name: 'tea',
          input: 'Which tea?',
          approve: true,
          checks: [
            { type: 'textContains', text: 'Green' },
            { type: 'textContains', pattern: '^green', flags: 'i' },
            { type: 'textExcludes', text: 'black' },
            { type: 'toolCalled', name: 'lookup', arguments: { query: 'tea' } },
            { type: 'toolNotCalled', name: 'remove' },
            { type: 'turnState', state: 'done' },
            { type: 'maxSteps', max: 2 },
            { type: 'maxInputTokens', max: 100 },
            { type: 'maxOutputTokens', max: 100 },
            { type: 'maxCostUsd', max: 1 },
            { type: 'maxDurationMs', max: 60_000 },
            { type: 'judge', rubric: 'Names a tea.' },
          ],
        },
      ],
    }
    const report = await runEval(config)
    expect(report.cases[0].checks.filter(c => !c.pass)).toEqual([])
    expect(report.pass).toBe(true)
    expect(report.cases[0].checks).toHaveLength(12)
  })

  it('refuses a check spec that it does not know, and a judge spec with no judge', async () => {
    const base = { provider: new FakeProvider([]), model: 'fake' }
    await expect(
      runEval({ ...base, cases: [{ name: 'a', input: 'Q', checks: [{ type: 'nope' } as never] }] }),
    ).rejects.toThrow('runEval: cases[0].checks[0] has the unknown type "nope".')
    await expect(
      runEval({
        ...base,
        cases: [{ name: 'a', input: 'Q', checks: [{ type: 'judge', rubric: 'R' }] }],
      }),
    ).rejects.toThrow('runEval: cases[0].checks[0] is a judge check, and the config has no judge.')
  })
})

describe('runEval checks each field of a spec', () => {
  const base = { provider: new FakeProvider([]), model: 'fake' }
  it.each([
    [{ type: 'toolCalled' }, 'needs a string "name"'],
    [{ type: 'toolNotCalled' }, 'needs a string "name"'],
    [{ type: 'turnState', state: 'nope' }, 'needs a "state" of pending, streaming'],
    [{ type: 'judge' }, 'needs a string "rubric"'],
    [{ type: 'textContains', pattern: '(' }, 'has a pattern that is not valid'],
    [{ type: 'textExcludes' }, 'needs "text" or "pattern"'],
    [{ type: 'maxSteps' }, 'needs a number "max"'],
    [{ type: 'maxCostUsd', max: '1' }, 'needs a number "max"'],
  ])('%j', async (spec, message) => {
    await expect(
      runEval({
        ...base,
        judge: { provider: new FakeProvider([]), model: 'j' },
        cases: [{ name: 'a', input: 'Q', checks: [spec as never] }],
      }),
    ).rejects.toThrow(`runEval: cases[0].checks[0] ${message}`)
  })
})

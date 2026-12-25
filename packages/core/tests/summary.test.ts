import { describe, expect, it } from 'vitest'
import type { ProviderMessage } from '@foreman-ts/protocol'
import { FakeProvider } from '@foreman-ts/test-support'
import type { Summarizer } from '../src/index.ts'
import { compactHistory, providerSummarizer, transcript } from '../src/index.ts'

const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
})
const assistant = (text: string): ProviderMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
})
const call: ProviderMessage = {
  role: 'assistant',
  content: [{ type: 'tool-call', id: 'c1', name: 'search', arguments: { q: 'x' } }],
}
const result: ProviderMessage = {
  role: 'user',
  content: [{ type: 'tool-result', id: 'c1', result: 'found' }],
}

/** 40 characters: 10 tokens. */
const ten = 'x'.repeat(40)

const recording = () => {
  const calls: { previous: string | null; messages: ProviderMessage[] }[] = []
  const summarize: Summarizer = async input => {
    calls.push({ previous: input.previous, messages: input.messages })
    return `summary ${calls.length}`
  }
  return { calls, summarize }
}

describe('compactHistory', () => {
  it('does nothing below the threshold', async () => {
    const { calls, summarize } = recording()
    const history = [user(ten), assistant(ten)]
    const out = await compactHistory(history, null, { thresholdTokens: 20, summarize })
    expect(out).toEqual({ summary: null, recent: history, changed: false })
    expect(calls).toEqual([])
  })

  it('summarizes old turns and keeps recent turns, cut at the start of a user turn', async () => {
    const { calls, summarize } = recording()
    const history = [user(ten), call, result, assistant(ten), user(ten), assistant(ten), user(ten)]
    const out = await compactHistory(history, null, {
      thresholdTokens: 30,
      keepTokens: 30,
      summarize,
    })
    // The cut cannot be between the tool call and its result: it is at a user turn.
    expect(out.summary).toEqual({ text: 'summary 1', covers: 4 })
    expect(out.recent).toEqual(history.slice(4))
    expect(out.changed).toBe(true)
    expect(calls).toEqual([{ previous: null, messages: history.slice(0, 4) }])
  })

  it('rolls the previous summary into the next one', async () => {
    const { calls, summarize } = recording()
    const history = [
      user(ten),
      assistant(ten),
      user(ten),
      assistant(ten),
      user(ten),
      assistant(ten),
      user(ten),
    ]
    const out = await compactHistory(
      history,
      { text: 'old', covers: 2 },
      { thresholdTokens: 30, keepTokens: 10, summarize },
    )
    expect(out.summary).toEqual({ text: 'summary 1', covers: 6 })
    expect(out.recent).toEqual([history[6]])
    expect(calls).toEqual([{ previous: 'old', messages: history.slice(2, 6) }])
  })

  it('keeps only the last user turn when the tokens to keep are not a number', async () => {
    const { calls, summarize } = recording()
    const history = [user(ten), assistant(ten), user(ten), assistant(ten), user(ten)]
    const out = await compactHistory(history, null, {
      thresholdTokens: 20,
      keepTokens: Number.NaN,
      summarize,
    })
    expect(out.summary).toEqual({ text: 'summary 1', covers: 4 })
    expect(out.recent).toEqual([history[4]])
    expect(calls[0]?.messages).toEqual(history.slice(0, 4))
  })

  it('keeps only the last user turn when the threshold is not a number', async () => {
    const { summarize } = recording()
    const history = [user(ten), assistant(ten), user(ten), assistant(ten), user(ten)]
    const options = { summarize } as unknown as Parameters<typeof compactHistory>[2]
    const out = await compactHistory(history, null, options)
    expect(out.summary?.covers).toBe(4)
  })

  it('keeps the last user turn when it is larger than the tokens to keep', async () => {
    const { summarize } = recording()
    const history = [user(ten), assistant(ten), user(ten.repeat(5)), assistant(ten)]
    const out = await compactHistory(history, null, {
      thresholdTokens: 10,
      keepTokens: 5,
      summarize,
    })
    expect(out.summary?.covers).toBe(2)
    expect(out.recent).toEqual(history.slice(2))
  })

  it('keeps the history when the summarizer gives no text', async () => {
    const history = [user(ten), assistant(ten), user(ten)]
    const summary = { text: 'before', covers: 0 }
    const out = await compactHistory(history, summary, {
      thresholdTokens: 10,
      summarize: async () => ' ',
    })
    expect(out).toEqual({ summary, recent: history, changed: false })
  })

  it('gives the history after the summary when there is nothing to summarize', async () => {
    const { calls, summarize } = recording()
    const history = [user(ten), assistant(ten), user(ten.repeat(10))]
    const out = await compactHistory(
      history,
      { text: 'old', covers: 2 },
      { thresholdTokens: 10, summarize },
    )
    expect(out).toEqual({
      summary: { text: 'old', covers: 2 },
      recent: [history[2]],
      changed: false,
    })
    expect(calls).toEqual([])
  })
})

describe('providerSummarizer', () => {
  it('asks the model for a summary of the transcript and the previous summary', async () => {
    const provider = new FakeProvider([FakeProvider.text('They talked about maps.')])
    const summarize = providerSummarizer(provider, { model: 'small' })
    const text = await summarize({
      previous: 'Earlier: hello.',
      messages: [user('Show a map'), call, result],
    })
    expect(text).toBe('They talked about maps.')
    const request = provider.requests[0]
    expect(request.model).toBe('small')
    expect(request.tools).toBeUndefined()
    const prompt = request.messages[0].content[0]
    expect(prompt).toEqual({
      type: 'text',
      text: `Previous summary:\nEarlier: hello.\n\nConversation:\n${transcript([user('Show a map'), call, result])}`,
    })
  })

  it('fails when the model fails', async () => {
    const provider = new FakeProvider([FakeProvider.error('overloaded')])
    const summarize = providerSummarizer(provider, { model: 'small' })
    await expect(summarize({ previous: null, messages: [user('x')] })).rejects.toThrow(
      'The summary failed: overloaded',
    )
  })
})

describe('transcript', () => {
  it('writes each part as a line', () => {
    expect(transcript([user('Hi'), call, result])).toBe(
      'User: Hi\nAssistant called search with {"q":"x"}\nTool result c1: found',
    )
  })

  it('leaves out the thinking of the model', () => {
    const thought: ProviderMessage = {
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'Hmm.', signature: 'sig' },
        { type: 'text', text: 'Yes.' },
      ],
    }
    expect(transcript([thought])).toBe('Assistant: Yes.')
  })
})

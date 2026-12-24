import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { EmbeddingProvider } from '@foreman-ts/core'
import { RecordedFetch } from '@foreman-ts/test-support'
import { OpenAIProvider } from '../src/index.ts'

const recording = (name: string) =>
  readFileSync(new URL(`../recordings/${name}`, import.meta.url), 'utf8')

describe('OpenAIProvider.embed', () => {
  it('posts to /embeddings and gives the vectors in the order of the input', async () => {
    const recorded = new RecordedFetch([{ body: recording('embeddings.json'), chunkSize: 9 }])
    const provider: EmbeddingProvider = new OpenAIProvider({
      apiKey: 'sk-test',
      baseURL: 'https://api.example.com/v1/',
      fetch: recorded.fetch,
    })
    const vectors = await provider.embed({
      model: 'text-embedding-3-small',
      input: ['green tea', 'a dog'],
      dimensions: 3,
    })
    expect(vectors).toEqual([
      [0.1, 0.2, -0.3],
      [0.5, -0.25, 0.125],
    ])
    expect(recorded.requests).toEqual([
      {
        url: 'https://api.example.com/v1/embeddings',
        method: 'POST',
        headers: expect.objectContaining({
          authorization: 'Bearer sk-test',
          'content-type': 'application/json',
        }),
        body: {
          model: 'text-embedding-3-small',
          input: ['green tea', 'a dog'],
          encoding_format: 'float',
          dimensions: 3,
        },
      },
    ])
  })

  it('throws an HTTP error with the message of the API', async () => {
    const recorded = new RecordedFetch([{ body: recording('rate-limit.json'), status: 429 }])
    const provider = new OpenAIProvider({ apiKey: 'sk-test', fetch: recorded.fetch })
    await expect(provider.embed({ model: 'm', input: ['x'] })).rejects.toThrow(
      'HTTP 429: Rate limit reached for gpt-4.1 in organization org-x on tokens per min (TPM).',
    )
  })

  it('throws when the answer does not have one vector for each text', async () => {
    const recorded = new RecordedFetch([{ body: recording('embeddings.json') }])
    const provider = new OpenAIProvider({ apiKey: 'sk-test', fetch: recorded.fetch })
    await expect(provider.embed({ model: 'm', input: ['x'] })).rejects.toThrow(
      'The embeddings answer has 2 vectors for 1 texts.',
    )
  })

  it('throws when the answer has no list of vectors', async () => {
    for (const body of ['[]', '{}', '{"data":{}}']) {
      const openai = new OpenAIProvider({ fetch: async () => new Response(body) })
      await expect(openai.embed({ model: 'm', input: ['a'] })).rejects.toThrow()
    }
  })
})

import { describe, expect, it } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { McpClient, McpError, mcpToolName } from '../src/index.ts'
import { connectMcp, createTransport } from '../src/node.ts'
import { makeServer } from './fixtures/server.ts'

/** A client and the test server, linked in memory. */
async function inMemory() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await makeServer().connect(serverSide)
  return McpClient.connect(clientSide)
}

const setCall = (
  server: Server,
  call: Parameters<typeof server.setRequestHandler<typeof CallToolRequestSchema>>[1],
) => server.setRequestHandler(CallToolRequestSchema, call)

describe('McpClient', () => {
  it('knows the name of the server', async () => {
    const client = await inMemory()
    expect(client.serverName).toBe('test-server')
    await client.close()
  })

  it('lists the tools of each page', async () => {
    const client = await inMemory()
    expect(await client.listTools()).toEqual([
      {
        name: 'add',
        description: 'Adds two numbers.',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
          required: ['a', 'b'],
        },
      },
      { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object' } },
    ])
  })

  it('calls a tool, and gives the text and the structured content', async () => {
    const client = await inMemory()
    expect(await client.callTool('add', { a: 40, b: 2 })).toEqual({
      ok: true,
      text: '42',
      structured: { sum: 42 },
      content: [{ type: 'text', text: '42' }],
    })
    expect(await client.callTool('fail', {})).toMatchObject({ ok: false, text: 'It broke.' })
  })

  /** A client on a server whose tool runs `call`. */
  async function withTool(call: Parameters<typeof setCall>[1]) {
    const server = new Server({ name: 's', version: '1' }, { capabilities: { tools: {} } })
    setCall(server, call)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    return McpClient.connect(clientSide)
  }

  it('keeps only the text blocks in the text, and each block in the content', async () => {
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' }
    const client = await withTool(() => ({
      content: [{ type: 'text', text: 'a' }, image, { type: 'text', text: 'b' }],
    }))
    expect(await client.callTool('any', {})).toStrictEqual({
      ok: true,
      text: 'a\nb',
      content: [{ type: 'text', text: 'a' }, image, { type: 'text', text: 'b' }],
    })
  })

  it('gives the messages of the progress, and skips a progress with no message', async () => {
    const client = await withTool(async (request, extra) => {
      const progressToken = request.params._meta?.progressToken
      if (progressToken === undefined) return { content: [{ type: 'text', text: 'no token' }] }
      for (const [progress, message] of [
        [1, undefined],
        [2, 'half'],
      ] as const)
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, ...(message ? { message } : {}) },
        })
      return { content: [] }
    })
    const seen: string[] = []
    await client.callTool('any', {}, { onProgress: text => seen.push(text) })
    expect(seen).toEqual(['half'])
    expect((await client.callTool('any', {})).text).toBe('no token')
  })

  it('gives the tools as provider tools and as handlers, with the name of the server', async () => {
    const client = await inMemory()
    expect((await client.providerTools()).map(tool => tool.name)).toEqual([
      'test-server__add',
      'test-server__fail',
    ])
    const handlers = await client.toolHandlers()
    expect(await handlers['test-server__add']?.({ a: 1, b: 2 })).toEqual({ sum: 3 })
    await expect(handlers['test-server__fail']?.({})).rejects.toBeInstanceOf(McpError)
  })

  it('makes tool names that the registry accepts', () => {
    expect(mcpToolName('My Server', 'read.file')).toBe('My_Server__read_file')
    expect(mcpToolName('s', 'x'.repeat(100))).toHaveLength(64)
  })

  it('lists and gets the prompts', async () => {
    const client = await inMemory()
    expect(await client.listPrompts()).toEqual([
      {
        name: 'review',
        description: 'Reviews code.',
        arguments: [{ name: 'language', description: 'The language.', required: true }],
      },
    ])
    expect(await client.getPrompt('review', { language: 'Ruby' })).toEqual({
      description: 'Reviews code.',
      messages: [{ role: 'user', text: 'Review this Ruby.' }],
    })
  })

  it('lists and reads the resources', async () => {
    const client = await inMemory()
    expect(await client.listResources()).toEqual([
      { uri: 'memo://readme', name: 'readme', mimeType: 'text/plain' },
    ])
    expect(await client.readResource('memo://readme')).toEqual([
      { uri: 'memo://readme', mimeType: 'text/plain', text: 'Read me.' },
    ])
  })
})

describe('the transports', () => {
  it('needs a command for stdio and a URL for Streamable HTTP', () => {
    const base = { name: 'x', url: null, command: null, args: [] }
    expect(() => createTransport({ ...base, transport: 'stdio' })).toThrow(McpError)
    expect(() => createTransport({ ...base, transport: 'streamable-http' })).toThrow(McpError)
    const empty = { ...base, url: '', command: '' }
    expect(() => createTransport({ ...empty, transport: 'stdio' })).toThrow('has no command')
    expect(() => createTransport({ ...empty, transport: 'streamable-http' })).toThrow('has no url')
  })

  it('connects over Streamable HTTP, with the fetch of the host and no network', async () => {
    const serverTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
    })
    await makeServer().connect(serverTransport)
    const seen: string[] = []
    const client = await connectMcp(
      {
        name: 'web',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        command: null,
        args: [],
      },
      {
        headers: { authorization: 'Bearer t' },
        fetch: async (url, init) => {
          const request = new Request(url, init)
          seen.push(request.headers.get('authorization') ?? '')
          return serverTransport.handleRequest(request)
        },
      },
    )
    expect(await client.callTool('add', { a: 2, b: 3 })).toMatchObject({ ok: true, text: '5' })
    expect(seen.every(header => header === 'Bearer t')).toBe(true)
    await client.close()
  })

  it('connects over stdio to a child process', async () => {
    const fixture = new URL('./fixtures/stdio-server.ts', import.meta.url).pathname
    const client = await connectMcp(
      { name: 'local', transport: 'stdio', url: null, command: process.execPath, args: [fixture] },
      { stderr: 'pipe' },
    )
    try {
      expect(await client.callTool('add', { a: 20, b: 22 })).toMatchObject({ ok: true, text: '42' })
    } finally {
      await client.close()
    }
  }, 20_000)
})

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run, testServer } from './helpers.ts'

function folder() {
  return mkdtempSync(join(tmpdir(), 'foreman-cli-'))
}

const livery = {
  name: 'Bench',
  tokens: {
    light: { background: '#ffffff', foreground: '#1c1917' },
    dark: { background: '#1c1917', foreground: '#fafaf9' },
  },
  launcher: { mode: 'bubble' },
}

describe('the resource commands', () => {
  it('adds a tool from flags', async () => {
    const server = testServer()
    const result = await run(server, [
      'tool',
      'add',
      'read_file',
      '--description',
      'Reads a file.',
      '--execution',
      'bridge',
      '--approval',
      'auto',
      '--input-schema',
      '{"type":"object","properties":{"path":{"type":"string"}}}',
    ])
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    const tools = await server.registry.list('tool')
    expect(tools.map(tool => tool.attributes)).toEqual([
      expect.objectContaining({
        name: 'read_file',
        description: 'Reads a file.',
        execution: 'bridge',
        approval: 'auto',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      }),
    ])
    expect(result.stdout).toContain(`Added tool read_file (${tools[0]?.id}).`)
  })

  it('reads a value from a file with @path', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'rule.md'), 'Use short sentences.\n')
    const server = testServer()
    const result = await run(server, ['rule', 'add', 'style', '--body', '@rule.md'], { cwd: dir })
    expect(result.code).toBe(0)
    const [rule] = await server.registry.list('rule')
    expect(rule?.attributes.body).toBe('Use short sentences.\n')
  })

  it('names the format of a data file that is not valid', async () => {
    const dir = folder()
    for (const [file, format] of [
      ['a.txt', 'JSON'],
      ['a.json', 'JSON'],
      ['a.yaml', 'YAML'],
      ['a.yml', 'YAML'],
    ] as const) {
      writeFileSync(join(dir, file), '{"a": [')
      const args = ['tool', 'add', 'x', '--input-schema', `@${file}`]
      const result = await run(testServer(), args, { cwd: dir })
      expect(result.stderr).toContain(`The file ${join(dir, file)} is not valid ${format}: `)
    }
  })

  it('sets booleans and lists from flags', async () => {
    const server = testServer()
    expect(
      (
        await run(server, [
          'hook',
          'add',
          'audit',
          '--event',
          '*',
          '--url',
          'https://hooks.example.com/foreman',
          '--no-enabled',
        ])
      ).code,
    ).toBe(0)
    expect(
      (
        await run(server, [
          'mcp',
          'add',
          'files',
          '--transport',
          'stdio',
          '--command',
          'npx',
          '--args',
          '-y',
          '--args',
          'files-server',
        ])
      ).code,
    ).toBe(0)
    const [hook] = await server.registry.list('hook')
    expect(hook?.attributes.enabled).toBe(false)
    const [mcp] = await server.registry.list('mcp-server')
    expect(mcp?.attributes.args).toEqual(['-y', 'files-server'])
  })

  it('refuses a value that is not one of the choices', async () => {
    const result = await run(testServer(), ['tool', 'add', 'x', '--execution', 'nowhere'])
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('nowhere')
  })

  it('adds an agent with its provider, skills and tools by name', async () => {
    const server = testServer()
    await run(server, ['provider', 'add', 'local', '--kind', 'ollama'])
    await run(server, ['tool', 'add', 'read_file'])
    await run(server, ['skill', 'add', 'writing', '--description', 'Write well.'])
    const result = await run(server, [
      'agent',
      'add',
      'Helper',
      '--kind',
      'loop',
      '--model',
      'llama3',
      '--provider',
      'local',
      '--skills',
      'writing',
      '--tools',
      'read_file',
    ])
    expect(result.stderr).toBe('')
    const [agent] = await server.registry.list('agent')
    const [provider] = await server.registry.list('provider')
    const [skill] = await server.registry.list('skill')
    const [tool] = await server.registry.list('tool')
    expect(agent?.relationships).toMatchObject({
      provider: { data: { type: 'provider', id: provider?.id } },
      skills: { data: [{ type: 'skill', id: skill?.id }] },
      tools: { data: [{ type: 'tool', id: tool?.id }] },
    })
  })

  it('fails when a related resource does not exist', async () => {
    const result = await run(testServer(), ['agent', 'add', 'Helper', '--provider', 'missing'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('No provider has the id or name missing.')
  })

  it('adds a skill from a SKILL.md file', async () => {
    const dir = folder()
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: release-notes\ndescription: Writes release notes.\n---\nUse a list.\n',
    )
    const server = testServer()
    const result = await run(server, ['skill', 'add', '--file', 'SKILL.md'], { cwd: dir })
    expect(result.stderr).toBe('')
    const [skill] = await server.registry.list('skill')
    expect(skill?.attributes).toMatchObject({
      name: 'release-notes',
      description: 'Writes release notes.',
      body: 'Use a list.\n',
    })
  })

  it('adds a livery from a livery file in JSON or YAML', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'livery.json'), JSON.stringify(livery))
    writeFileSync(
      join(dir, 'night.yaml'),
      [
        'name: Night',
        'tokens:',
        '  light: { background: "#ffffff" }',
        '  dark: { background: "#000000" }',
        'launcher: { mode: inline }',
      ].join('\n'),
    )
    const server = testServer()
    expect((await run(server, ['livery', 'add', '--file', 'livery.json'], { cwd: dir })).code).toBe(
      0,
    )
    expect((await run(server, ['livery', 'add', '--file', 'night.yaml'], { cwd: dir })).code).toBe(
      0,
    )
    const liveries = await server.registry.list('livery')
    expect(liveries.map(item => item.attributes.name)).toEqual(['Bench', 'Night'])
    expect(liveries[0]?.attributes.document).toEqual(livery)
  })

  it('shows the error of the server', async () => {
    const result = await run(testServer(), [
      'provider',
      'add',
      'anthropic',
      '--kind',
      'anthropic',
      '--credential-ref',
      'sk-raw-key',
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('/data/attributes/credentialRef')
  })

  it('lists the resources of a kind as a table or as JSON', async () => {
    const server = testServer()
    await run(server, ['tool', 'add', 'read_file', '--execution', 'bridge'])
    await run(server, ['tool', 'add', 'search'])
    const table = await run(server, ['tool', 'list'])
    expect(table.code).toBe(0)
    const lines = table.stdout.trim().split('\n')
    expect(lines[0]).toMatch(/^NAME\s+ID\s+EXECUTION\s+APPROVAL$/)
    expect(lines[1]).toMatch(/^read_file\s+\S+\s+bridge\s+ask$/)
    expect(lines[2]).toMatch(/^search\s+\S+\s+server\s+ask$/)
    const json = await run(server, ['tool', 'list', '--json'])
    const parsed: unknown = JSON.parse(json.stdout)
    expect(parsed).toEqual([
      expect.objectContaining({
        type: 'tool',
        attributes: expect.objectContaining({ name: 'read_file' }),
      }),
      expect.objectContaining({
        type: 'tool',
        attributes: expect.objectContaining({ name: 'search' }),
      }),
    ])
  })

  it('shows each kind of value in a cell of the table', async () => {
    const server = testServer()
    await run(server, ['skill', 'add', 'writing', '--description', 'Write well.'])
    await run(server, ['provider', 'add', 'local', '--kind', 'ollama'])
    expect((await run(server, ['skill', 'list'])).stdout).toMatch(/writing +\S+ +1 +true\n$/)
    const providers = (await run(server, ['provider', 'list'])).stdout.split('\n')
    expect(providers[1]).toMatch(/^local +\S+ +ollama +-$/)
    // The columns line up, and no line ends with a space.
    expect(providers[0]?.indexOf('KIND')).toBe(providers[1]?.indexOf('ollama'))
    expect(providers.every(line => line === line.trimEnd())).toBe(true)
  })

  it('adds each item of a JSON list flag, and refuses a flag that is not JSON', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'more.json'), '[{"keyword":"b"},{"keyword":"c"}]')
    const server = testServer()
    const args = ['--triggers', '{"keyword":"a"}', '--triggers', '@more.json']
    const result = await run(server, ['rule', 'add', 'style', ...args], { cwd: dir })
    expect(result.stderr).toBe('')
    const [rule] = await server.registry.list('rule')
    expect(rule?.attributes.triggers).toEqual([
      { keyword: 'a' },
      { keyword: 'b' },
      { keyword: 'c' },
    ])
    const bad = await run(testServer(), ['tool', 'add', 'x', '--input-schema', '{'])
    expect(bad.stderr).toContain('The value of --input-schema is not valid JSON.')
  })

  it('tells in the help what the file of a kind can hold', async () => {
    const help = async (kind: string) =>
      (await run(testServer(), [kind, 'add', '--help'])).stdout.replace(/\s+/g, ' ')
    expect(await help('skill')).toContain('a SKILL.md, JSON or YAML file.')
    expect(await help('livery')).toContain('Read the livery file (JSON or YAML)')
    expect(await help('tool')).toContain('Read the fields from a JSON or YAML file.')
  })

  it('says when a kind has no resources', async () => {
    const result = await run(testServer(), ['rule', 'list'])
    expect(result.stdout).toBe('No rules.\n')
  })

  it('shows one resource by name or id, as JSON or YAML', async () => {
    const server = testServer()
    await run(server, ['rule', 'add', 'style', '--body', 'Be short.'])
    const [rule] = await server.registry.list('rule')
    const byName = await run(server, ['rule', 'show', 'style'])
    expect(JSON.parse(byName.stdout)).toMatchObject({
      type: 'rule',
      id: rule?.id,
      attributes: { name: 'style', body: 'Be short.' },
    })
    const byId = await run(server, ['rule', 'show', rule?.id ?? '', '--yaml'])
    expect(byId.stdout).toContain('name: style')
    expect(byId.stdout).toContain('body: Be short.')
  })

  it('removes a resource by name or id', async () => {
    const server = testServer()
    await run(server, ['rule', 'add', 'style'])
    const result = await run(server, ['rule', 'remove', 'style'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Removed rule style')
    expect(await server.registry.list('rule')).toEqual([])
  })

  it('fails to show or remove a resource that does not exist', async () => {
    const server = testServer()
    const shown = await run(server, ['tool', 'show', 'missing'])
    expect(shown.code).toBe(1)
    expect(shown.stderr).toBe('foreman: No tool has the id or name missing.\n')
    expect((await run(server, ['tool', 'remove', 'missing'])).code).toBe(1)
  })

  it('reads the server and the token from flags before the environment', async () => {
    const server = testServer()
    const refused = await run(server, ['tool', 'list', '--token', 'wrong'])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('401')
    const noEnv = await run(
      server,
      ['tool', 'list', '--server', 'http://foreman.test', '--token', 'secret'],
      {
        env: {},
      },
    )
    expect(noEnv.code).toBe(0)
  })

  it('shows help for each kind', async () => {
    const result = await run(testServer(), ['tool', '--help'])
    expect(result.code).toBe(0)
    for (const command of ['add', 'list', 'show', 'remove'])
      expect(result.stdout).toContain(command)
    const add = await run(testServer(), ['agent', 'add', '--help'])
    expect(add.stdout).toContain('--provider')
    expect(add.stdout).toContain('--instructions')
  })
})

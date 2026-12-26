import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { run, testServer } from './helpers.ts'

function folder() {
  return mkdtempSync(join(tmpdir(), 'foreman-apply-'))
}

const config = {
  providers: [{ name: 'local', kind: 'ollama', baseUrl: 'http://localhost:11434' }],
  tools: [
    { name: 'read_file', description: 'Reads a file.', execution: 'bridge', approval: 'auto' },
  ],
  rules: [{ name: 'style', body: 'Use short sentences.' }],
  liveries: [{ file: 'livery.json' }],
  skills: [{ file: 'skills/notes/SKILL.md' }],
  mcpServers: [{ name: 'files', transport: 'stdio', command: 'npx', args: ['files-server'] }],
  hooks: [{ name: 'audit', event: '*', url: 'https://hooks.example.com/foreman' }],
  agents: [
    {
      name: 'Helper',
      kind: 'loop',
      model: 'llama3',
      provider: 'local',
      skills: ['release-notes'],
      tools: ['read_file'],
    },
  ],
}

/** A folder with a livery file and a skill folder next to the config file. */
function project() {
  const dir = folder()
  writeFileSync(
    join(dir, 'livery.json'),
    JSON.stringify({
      name: 'Bench',
      tokens: { light: { primary: '#57534e' }, dark: { primary: '#d6d3d1' } },
      launcher: { mode: 'side-panel' },
    }),
  )
  mkdirSync(join(dir, 'skills', 'notes'), { recursive: true })
  writeFileSync(
    join(dir, 'skills', 'notes', 'SKILL.md'),
    '---\nname: release-notes\ndescription: Writes release notes.\n---\nUse a list.\n',
  )
  return dir
}

async function counts(server: ReturnType<typeof testServer>) {
  const out: Record<string, number> = {}
  for (const type of [
    'provider',
    'tool',
    'rule',
    'livery',
    'skill',
    'mcp-server',
    'hook',
    'agent',
  ] as const)
    out[type] = (await server.registry.list(type)).length
  return out
}

describe('foreman apply', () => {
  it('registers each kind from one JSON file, with relationships by name', async () => {
    const dir = project()
    writeFileSync(join(dir, 'foreman.config.json'), JSON.stringify(config))
    const server = testServer()
    const result = await run(server, ['apply', '-f', 'foreman.config.json'], { cwd: dir })
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(await counts(server)).toEqual({
      provider: 1,
      tool: 1,
      rule: 1,
      livery: 1,
      skill: 1,
      'mcp-server': 1,
      hook: 1,
      agent: 1,
    })
    const [agent] = await server.registry.list('agent')
    const [provider] = await server.registry.list('provider')
    expect(agent?.relationships?.provider?.data?.id).toBe(provider?.id)
    expect(result.stdout).toContain('created agent Helper')
    expect(result.stdout).toContain('8 created, 0 updated, 0 unchanged.')
  })

  it('is idempotent: a second run changes nothing', async () => {
    const dir = project()
    writeFileSync(join(dir, 'foreman.config.json'), JSON.stringify(config))
    const server = testServer()
    await run(server, ['apply', '-f', 'foreman.config.json'], { cwd: dir })
    const [skill] = await server.registry.list('skill')
    const second = await run(server, ['apply', '-f', 'foreman.config.json'], { cwd: dir })
    expect(second.code).toBe(0)
    expect(second.stdout).toContain('0 created, 0 updated, 8 unchanged.')
    const [again] = await server.registry.list('skill')
    expect(again?.attributes.version).toBe(skill?.attributes.version)
    expect(await counts(server)).toMatchObject({ tool: 1, agent: 1 })
  })

  it('updates only the resources that changed', async () => {
    const dir = project()
    writeFileSync(join(dir, 'foreman.config.json'), JSON.stringify(config))
    const server = testServer()
    await run(server, ['apply', '-f', 'foreman.config.json'], { cwd: dir })
    const changed = {
      ...config,
      tools: [{ ...config.tools[0], description: 'Reads one file.' }],
    }
    writeFileSync(join(dir, 'foreman.config.json'), JSON.stringify(changed))
    const result = await run(server, ['apply', '-f', 'foreman.config.json'], { cwd: dir })
    expect(result.stdout).toContain('updated tool read_file')
    expect(result.stdout).toContain('0 created, 1 updated, 7 unchanged.')
    const [tool] = await server.registry.list('tool')
    expect(tool?.attributes.description).toBe('Reads one file.')
  })

  it('reads a YAML file', async () => {
    const dir = folder()
    writeFileSync(
      join(dir, 'foreman.config.yaml'),
      ['rules:', '  - name: style', '    body: Be short.', 'tools:', '  - name: search'].join('\n'),
    )
    const server = testServer()
    const result = await run(server, ['apply', '-f', 'foreman.config.yaml'], { cwd: dir })
    expect(result.stderr).toBe('')
    expect(await counts(server)).toMatchObject({ rule: 1, tool: 1 })
  })

  it('reads a TypeScript file with a default export, as an object or a function', async () => {
    const dir = folder()
    writeFileSync(
      join(dir, 'foreman.config.ts'),
      [
        "import type { ForemanConfig } from '@foreman-ts/cli'",
        'const tools: ForemanConfig["tools"] = [{ name: "search" }]',
        'export default async (): Promise<ForemanConfig> => ({ tools })',
      ].join('\n'),
    )
    const server = testServer()
    const result = await run(server, ['apply', '-f', 'foreman.config.ts'], { cwd: dir })
    expect(result.stderr).toBe('')
    expect(await counts(server)).toMatchObject({ tool: 1 })
  })

  it('loads a TypeScript config file with the type stripping of Node itself', async () => {
    const dir = folder()
    const file = join(dir, 'foreman.config.ts')
    writeFileSync(
      file,
      [
        "import type { ForemanConfig } from '@foreman-ts/cli'",
        'const config: ForemanConfig = { rules: [{ name: "style", body: "Be short." }] }',
        'export default config',
      ].join('\n'),
    )
    const script = `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); process.stdout.write(JSON.stringify(m.default))`
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ])
    expect(JSON.parse(stdout)).toEqual({ rules: [{ name: 'style', body: 'Be short.' }] })
  })

  it('refuses an unknown key, an unknown field and a name that is used two times', async () => {
    const dir = folder()
    const server = testServer()
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ widgets: [] }))
    const a = await run(server, ['apply', '-f', 'a.json'], { cwd: dir })
    expect(a.code).toBe(1)
    expect(a.stderr).toContain('widgets')
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ tools: [{ name: 'x', colour: 'red' }] }))
    const b = await run(server, ['apply', '-f', 'b.json'], { cwd: dir })
    expect(b.stderr).toContain('A tool has no field colour.')
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ tools: [{ name: 'x' }, { name: 'x' }] }))
    const c = await run(server, ['apply', '-f', 'c.json'], { cwd: dir })
    expect(c.stderr).toContain('The config has two tools with the name x.')
    expect(await counts(server)).toMatchObject({ tool: 0 })
  })

  it('refuses a file that reads itself', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ tools: [{ name: 'x', file: 'x.json' }] }))
    writeFileSync(join(dir, 'x.json'), JSON.stringify({ file: 'y.json' }))
    writeFileSync(join(dir, 'y.json'), JSON.stringify({ description: 'Y.', file: './x.json' }))
    const server = testServer()
    const result = await run(server, ['apply', '-f', 'a.json'], { cwd: dir })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`The file ${join(dir, 'x.json')} reads itself.`)
    writeFileSync(join(dir, 'y.json'), JSON.stringify({ description: 'Y.', approval: 'auto' }))
    expect((await run(server, ['apply', '-f', 'a.json'], { cwd: dir })).code).toBe(0)
    const [tool] = await server.resources.list('tool')
    expect(tool?.attributes).toMatchObject({ description: 'Y.', approval: 'auto' })
  })

  it('tells why a config file does not load', async () => {
    const dir = folder()
    const errors: [string, string, string][] = [
      ['a.txt', '{}', 'The config file must be .ts, .js, .mjs, .json, .yaml or .yml: '],
      ['a.json', '[]', 'The config must be an object.'],
      ['b.json', '{"tools":{}}', 'The tools of the config must be a list of objects.'],
      ['c.json', '{"tools":[1]}', 'The tools of the config must be a list of objects.'],
      [
        'a.mjs',
        'throw new Error("No disk.")',
        `The CLI cannot load ${join(dir, 'a.mjs')}: No disk.`,
      ],
      ['a.mts', 'throw new Error("No disk.")', 'No disk. A .ts file needs Node 22.18 or later.'],
      ['a.ts', 'throw new Error("No disk.")', 'No disk. A .ts file needs Node 22.18 or later.'],
    ]
    for (const [file, text, message] of errors) {
      writeFileSync(join(dir, file), text)
      const result = await run(testServer(), ['apply', '-f', file], { cwd: dir })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(message)
      if (file === 'a.mjs') expect(result.stderr).not.toContain('needs Node')
    }
  })

  it('takes the exports of a module that has no default export', async () => {
    const dir = folder()
    writeFileSync(join(dir, 'a.mjs'), 'export const rules = [{ name: "style" }]')
    const server = testServer()
    const result = await run(server, ['apply', '-f', 'a.mjs'], { cwd: dir })
    expect(result.stderr).toBe('')
    expect(await counts(server)).toMatchObject({ rule: 1 })
  })

  it('updates a resource when only a relationship changed', async () => {
    const dir = folder()
    const server = testServer()
    const apply = (agent: object) => {
      const providers = [
        { name: 'one', kind: 'ollama' },
        { name: 'two', kind: 'ollama' },
      ]
      const agents = [{ name: 'Helper', kind: 'loop', ...agent }]
      writeFileSync(join(dir, 'a.json'), JSON.stringify({ providers, agents }))
      return run(server, ['apply', '-f', 'a.json'], { cwd: dir })
    }
    await apply({})
    for (const provider of ['one', 'two', null]) {
      expect((await apply({ provider })).stdout).toContain('updated agent Helper')
      expect((await apply({ provider })).stdout).toContain('unchanged agent Helper')
    }
  })

  it('needs a file', async () => {
    const result = await run(testServer(), ['apply'])
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('--file')
  })
})

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ForemanApi } from '../src/index.ts'
import { expandEntry, loadEntryFile, toJson, writeOf } from '../src/entries.ts'
import { KINDS } from '../src/kinds.ts'
import { BASE_URL, TOKEN, fetchOf, testServer } from './helpers.ts'

function kindOf(type: string) {
  const kind = KINDS.find(item => item.type === type)
  if (kind === undefined) throw new Error(`No kind ${type}`)
  return kind
}

function apiOf() {
  return new ForemanApi({ baseUrl: BASE_URL, token: TOKEN, fetch: fetchOf(testServer()) })
}

const folder = () => mkdtempSync(join(tmpdir(), 'foreman-entries-'))

describe('toJson', () => {
  it('keeps each JSON value', () => {
    const value = { a: null, b: 'x', c: false, d: 1.5, e: [1, { f: [] }] }
    expect(toJson(value, 'tool')).toEqual(value)
  })

  it('names the place of a value that is not JSON', () => {
    const values: [unknown, string][] = [
      [undefined, 'tool'],
      [Number.NaN, 'tool'],
      [() => 1, 'tool'],
      [{ a: [1, Infinity] }, 'tool.a[1]'],
    ]
    for (const [value, place] of values)
      expect(() => toJson(value, 'tool')).toThrow(`${place} is not a JSON value.`)
  })
})

describe('loadEntryFile', () => {
  it('tells why a file does not load', async () => {
    const dir = folder()
    const files: [string, string, string, string][] = [
      ['tool', 'a.md', '', 'A tool cannot come from a .md file.'],
      ['skill', 'b.md', 'no front matter', `The skill file ${join(dir, 'b.md')} is not valid: `],
      ['tool', 'a.txt', '{}', 'must be .json, .yaml, .yml or .md.'],
      ['tool', 'a.json', '[]', `The file ${join(dir, 'a.json')} must hold an object.`],
    ]
    for (const [type, file, text, message] of files) {
      writeFileSync(join(dir, file), text)
      await expect(loadEntryFile(kindOf(type), join(dir, file))).rejects.toThrow(message)
    }
    const missing = join(dir, 'missing.json')
    await expect(loadEntryFile(kindOf('tool'), missing)).rejects.toThrow(
      `The CLI cannot read the file ${missing}.`,
    )
  })

  it('takes a livery file as the document, or as an entry with a document', async () => {
    const dir = folder()
    const path = join(dir, 'a.json')
    const document = { name: 'Bench', tokens: {} }
    writeFileSync(path, JSON.stringify(document))
    expect(await loadEntryFile(kindOf('livery'), path)).toMatchObject({ document })
    writeFileSync(path, JSON.stringify({ name: 'Other', document }))
    expect(await loadEntryFile(kindOf('livery'), path)).toEqual({ name: 'Other', document })
  })

  it('gives the livery of a SKILL.md file only when it has one', async () => {
    const path = join(folder(), 'SKILL.md')
    writeFileSync(path, '---\nname: a\ndescription: b\n---\nText.\n')
    expect(await loadEntryFile(kindOf('skill'), path)).not.toHaveProperty('livery')
  })
})

describe('expandEntry', () => {
  it('reads an absolute path, and refuses a file that is not a path', async () => {
    const path = join(folder(), 'a.json')
    writeFileSync(path, '{"name":"a","description":"File."}')
    const kind = kindOf('tool')
    expect(await expandEntry(kind, { file: path, name: 'b' }, '/nowhere')).toEqual({
      name: 'b',
      description: 'File.',
    })
    await expect(expandEntry(kind, { file: 1 }, '/')).rejects.toThrow(
      'The file of a tool must be a path.',
    )
  })
})

describe('writeOf', () => {
  it('finds the ids of the related resources, and leaves out undefined', async () => {
    const api = apiOf()
    const provider = await api.create('provider', { name: 'local', kind: 'ollama' })
    const tool = await api.create('tool', { name: 'search' })
    const entry = { name: 'Helper', model: undefined, provider: 'local', tools: 'search' }
    expect(await writeOf(api, kindOf('agent'), entry)).toEqual({
      name: 'Helper',
      attributes: { name: 'Helper' },
      relationships: {
        provider: { data: { type: 'provider', id: provider.id } },
        tools: { data: [{ type: 'tool', id: tool.id }] },
      },
    })
    expect(await writeOf(api, kindOf('agent'), { name: 'Helper', provider: null })).toMatchObject({
      relationships: { provider: { data: null } },
    })
  })

  it('refuses an entry with no name, and a reference that is not a text', async () => {
    const api = apiOf()
    const entries: [Record<string, unknown>, string][] = [
      [{}, 'A agent needs a name.'],
      [{ name: '' }, 'A agent needs a name.'],
      [{ name: 5 }, 'A agent needs a name.'],
      [{ name: 'a', provider: 5 }, 'agent.provider must be a name or an id.'],
      [{ name: 'a', tools: [5] }, 'Each item of agent.tools must be a name or an id.'],
    ]
    for (const [entry, message] of entries)
      await expect(writeOf(api, kindOf('agent'), entry)).rejects.toThrow(message)
  })
})

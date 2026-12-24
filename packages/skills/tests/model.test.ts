import { describe, expect, it } from 'vitest'
import { skillSchema as protocolSkillSchema } from '@foreman-ts/protocol'
import {
  InvalidSkillError,
  SKILL_META_FIELDS,
  canonicalSkill,
  isSkillName,
  parseSkill,
  skillSchema,
  splitSkill,
  validateSkill,
} from '../src/index.ts'
import type { Skill } from '../src/index.ts'

const full: Skill = {
  name: 'pdf-forms',
  description: 'Fill PDF forms. Use it when the user gives a PDF form.',
  license: 'MIT',
  compatibility: 'Needs Python 3.11',
  metadata: { author: 'acme', version: '1.0' },
  'allowed-tools': 'Read Bash',
  tools: ['read_pdf'],
  rules: ['no-secrets'],
  livery: 'workbench',
  model: { prefer: ['claude-sonnet'], minContextTokens: 32000 },
  triggers: [{ glob: '**/*.pdf' }, { keyword: 'form' }],
  pinned: false,
  body: '# PDF forms\n\nRead the form first.\n',
  files: { 'scripts/fill.py': 'print("fill")\n' },
}

describe('the skill model', () => {
  it('re-exports the JSON Schema of @foreman-ts/protocol', () => {
    expect(skillSchema).toBe(protocolSkillSchema)
  })

  it('lists each frontmatter field of the schema', () => {
    expect([...SKILL_META_FIELDS]).toEqual(Object.keys(protocolSkillSchema.properties))
  })

  it('accepts a skill with all fields', () => {
    const result = validateSkill(full)
    expect(result).toEqual({ ok: true, skill: full })
  })

  it('accepts a skill with only a name, a description and a body', () => {
    expect(validateSkill({ name: 'a', description: 'b', body: '' }).ok).toBe(true)
  })

  it('reports each problem with a JSON pointer', () => {
    const result = validateSkill({ name: 'Bad Name', body: 3, colour: 'red' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    const pointers = result.issues.map(issue => issue.path).sort()
    expect(pointers).toEqual(['', '/body', '/colour', '/name'])
  })

  it('refuses a value that is not an object', () => {
    expect(validateSkill('skill').ok).toBe(false)
    expect(validateSkill(null).ok).toBe(false)
    expect(validateSkill([]).ok).toBe(false)
  })

  it('refuses a file path that leaves the folder or replaces SKILL.md', () => {
    for (const path of ['../x', '/etc/passwd', 'a/../../b', 'SKILL.md', '', 'a\\b', 'a//b']) {
      const result = validateSkill({ name: 'a', description: 'b', body: '', files: { [path]: '' } })
      expect(result.ok, path).toBe(false)
    }
  })

  it('checks a skill name', () => {
    expect(['a', 'pdf-forms', 'x2'].every(isSkillName)).toBe(true)
    expect(['', 'A', 'a--b', '-a', 'a/b', '../a', 'a'.repeat(65)].some(isSkillName)).toBe(false)
  })

  it('refuses a files field that is not an object', () => {
    const result = validateSkill({ name: 'a', description: 'b', body: '', files: 'x' })
    expect(result).toEqual({
      ok: false,
      issues: [{ path: '/files', message: 'must be an object' }],
    })
  })

  it('refuses a file that is not text', () => {
    const result = validateSkill({ name: 'a', description: 'b', body: '', files: { x: 1 } })
    expect(result.ok).toBe(false)
  })

  it('throws InvalidSkillError from parseSkill', () => {
    expect(() => parseSkill({ name: 'a' })).toThrow(InvalidSkillError)
    try {
      parseSkill({ name: 'a' })
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidSkillError)
      expect((error as InvalidSkillError).issues.length).toBeGreaterThan(0)
    }
    expect(parseSkill(full)).toEqual(full)
  })

  it('puts the fields in schema order and removes undefined fields', () => {
    const skill = canonicalSkill({
      body: 'x',
      pinned: undefined,
      description: 'd',
      name: 'n',
      files: {},
    } as Skill)
    expect(Object.keys(skill)).toEqual(['name', 'description', 'body'])
  })

  it('splits a skill into its frontmatter, its body and its files', () => {
    const { meta, body, files } = splitSkill(full)
    expect(Object.keys(meta)).toEqual([...SKILL_META_FIELDS])
    expect(body).toBe(full.body)
    expect(files).toEqual(full.files)
  })
})

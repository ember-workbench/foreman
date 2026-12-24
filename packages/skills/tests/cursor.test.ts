import { describe, expect, it } from 'vitest'
import type { Skill } from '../src/index.ts'
import { InvalidSkillError } from '../src/index.ts'
import { cursorRule } from '../src/cursor.ts'
import { fullSkill } from './fixtures.ts'

const text = `---
description: Rules for the API routes.
globs: src/api/**/*.ts,*.sql
alwaysApply: false
---

Check the input of each route.
`

const skill: Skill = {
  name: 'api-routes',
  description: 'Rules for the API routes.',
  triggers: [{ glob: 'src/api/**/*.ts' }, { glob: '*.sql' }],
  body: 'Check the input of each route.\n',
}

describe('the Cursor rule codec (.mdc)', () => {
  it('reads a rule, with unquoted globs that YAML cannot read', () => {
    expect(cursorRule.decode(text, { path: '.cursor/rules/api-routes.mdc' })).toEqual(skill)
  })

  it('takes the name from the path when the name is null', () => {
    const options = { name: null, path: '.cursor/rules/api-routes.mdc' } as unknown as Parameters<
      typeof cursorRule.decode
    >[1]
    expect(cursorRule.decode(text, options)).toEqual(skill)
  })

  it('writes what it reads (text round trip)', () => {
    const read = cursorRule.decode(text, { name: 'api-routes' })
    expect(cursorRule.encode(read).value).toBe(text)
  })

  it('reads what it writes (skill round trip)', () => {
    const encoded = cursorRule.encode(skill)
    expect(encoded.path).toBe('.cursor/rules/api-routes.mdc')
    expect(encoded.lost).toEqual([])
    expect(cursorRule.decode(encoded.value, { path: encoded.path ?? '' })).toEqual(skill)
  })

  it('maps alwaysApply to pinned', () => {
    const pinned: Skill = { name: 'always', description: 'Always.', pinned: true, body: 'B' }
    const encoded = cursorRule.encode(pinned)
    expect(encoded.value).toBe('---\ndescription: Always.\nglobs:\nalwaysApply: true\n---\n\nB')
    expect(cursorRule.decode(encoded.value, { name: 'always' })).toEqual(pinned)
  })

  it('reads the empty fields that Cursor writes, quoted values and a glob list', () => {
    const read = cursorRule.decode(
      '---\ndescription: "A: quoted value"\nglobs: ["a/**", "b/**"]\nalwaysApply:\n---\nBody',
      { path: 'x/My Rule.mdc' },
    )
    expect(read).toEqual({
      name: 'my-rule',
      description: 'A: quoted value',
      triggers: [{ glob: 'a/**' }, { glob: 'b/**' }],
      body: 'Body',
    })
  })

  it('quotes a description that needs it', () => {
    const encoded = cursorRule.encode({ name: 'a', description: '"Two"\nlines', body: '' })
    expect(encoded.value).toContain('description: "\\"Two\\"\\nlines"\n')
    expect(cursorRule.decode(encoded.value, { name: 'a' }).description).toBe('"Two"\nlines')
  })

  it('uses the first line of the body when the rule has no description', () => {
    const read = cursorRule.decode(
      '---\ndescription:\nglobs:\nalwaysApply: false\n---\n# Title\n',
      {
        name: 'a',
      },
    )
    expect(read.description).toBe('Title')
  })

  it('pins a rule with alwaysApply true as text, and gives a default description', () => {
    const read = cursorRule.decode('---\nalwaysApply: true\n---\n', { name: 'a' })
    expect(read.pinned).toBe(true)
    expect(read.description).toBe('A Cursor rule.')
  })

  it('refuses a rule with no name, or a bad line', () => {
    expect(() => cursorRule.decode(text)).toThrow(InvalidSkillError)
    expect(() => cursorRule.decode('---\nnot a field\n---\n', { name: 'a' })).toThrow(
      InvalidSkillError,
    )
  })

  it('reports the fields and the triggers that it cannot hold', () => {
    expect(cursorRule.encode(fullSkill).lost).toEqual([
      'license',
      'compatibility',
      'metadata',
      'allowed-tools',
      'tools',
      'rules',
      'livery',
      'model',
      'triggers',
      'files',
    ])
  })
})

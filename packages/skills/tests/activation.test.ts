import { describe, expect, it } from 'vitest'
import {
  LOAD_SKILL_TOOL,
  activateSkills,
  activeSkillsText,
  loadSkill,
  loadSkillTool,
  matchGlob,
  matchTrigger,
  skillIndex,
} from '../src/index.ts'
import type { Skill } from '../src/index.ts'

describe('matchGlob', () => {
  it.each([
    ['**/*.ts', 'src/a/b.ts', true],
    ['**/*.ts', 'b.ts', true],
    ['**/*.ts', 'b.tsx', false],
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'lib/a.ts', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/**/test/*.ts', 'src/test/a.ts', true],
    ['src/**/test/*.ts', 'src/x/y/test/a.ts', true],
    ['*.sql', 'db/schema.sql', true],
    ['*.sql', 'schema.sql', true],
    ['file?.md', 'file1.md', true],
    ['file?.md', 'file10.md', false],
    ['*.{ts,gts}', 'app/a.gts', true],
    ['*.{ts,gts}', 'app/a.js', false],
    ['[ab].md', 'a.md', true],
    ['[!ab].md', 'a.md', false],
    ['[!ab].md', 'c.md', true],
    ['docs/a+b (1).md', 'docs/a+b (1).md', true],
    ['./src/*.ts', 'src/a.ts', true],
    ['src/*.ts', './src/a.ts', true],
    ['a[b.md', 'a[b.md', true],
    ['a{b.md', 'a{b.md', true],
    ['a**b', 'ax/yb', true],
    ['x**/y', 'xab/y', true],
  ])('%s matches %s: %s', (glob, path, expected) => {
    expect(matchGlob(glob, path)).toBe(expected)
  })
})

describe('matchTrigger', () => {
  it('matches a glob against each file of the context', () => {
    expect(matchTrigger({ glob: '*.pdf' }, { files: ['a.txt', 'forms/b.pdf'] })).toBe(true)
    expect(matchTrigger({ glob: '*.pdf' }, { files: ['a.txt'] })).toBe(false)
    expect(matchTrigger({ glob: '*.pdf' }, {})).toBe(false)
  })

  it('matches a route and its child routes', () => {
    expect(matchTrigger({ route: 'admin' }, { route: 'admin' })).toBe(true)
    expect(matchTrigger({ route: 'admin' }, { route: 'admin.users' })).toBe(true)
    expect(matchTrigger({ route: '/admin' }, { route: '/admin/users' })).toBe(true)
    expect(matchTrigger({ route: 'admin' }, { route: 'administrator' })).toBe(false)
    expect(matchTrigger({ route: 'admin' }, {})).toBe(false)
  })

  it('matches a keyword as a whole word, in any case', () => {
    expect(matchTrigger({ keyword: 'invoice' }, { message: 'Send the Invoice now.' })).toBe(true)
    expect(matchTrigger({ keyword: 'invoice' }, { message: 'Send the invoices.' })).toBe(false)
    expect(matchTrigger({ keyword: 'tax form' }, { message: 'A tax form, please' })).toBe(true)
    expect(matchTrigger({ keyword: 'c++' }, { message: 'Use C++ here' })).toBe(true)
    expect(matchTrigger({ keyword: 'invoice' }, {})).toBe(false)
  })

  it('matches an agent id', () => {
    expect(matchTrigger({ agent: 'coder' }, { agent: 'coder' })).toBe(true)
    expect(matchTrigger({ agent: 'coder' }, { agent: 'writer' })).toBe(false)
  })
})

const skills: Skill[] = [
  { name: 'zeta', description: 'Z.', body: 'Zeta body.' },
  { name: 'pdf', description: 'PDF.', triggers: [{ glob: '*.pdf' }], body: 'PDF body.' },
  { name: 'house-style', description: 'Style.', pinned: true, body: 'Style body.' },
  { name: 'admin', description: 'Admin.', body: 'Admin body.' },
  {
    name: 'billing',
    description: 'Billing.',
    triggers: [{ keyword: 'invoice' }],
    body: 'Billing body.',
    files: { 'rates.md': 'Rates.' },
  },
]

describe('activateSkills', () => {
  it('gives each skill a state, in name order', () => {
    const result = activateSkills(skills, { files: ['a.pdf'] })
    expect(result.map(a => [a.skill.name, a.state])).toEqual([
      ['admin', 'available'],
      ['billing', 'available'],
      ['house-style', 'pinned'],
      ['pdf', 'triggered'],
      ['zeta', 'available'],
    ])
    expect(result.find(a => a.skill.name === 'pdf')?.trigger).toEqual({ glob: '*.pdf' })
  })

  it('turns a skill off when the user toggles it off, and a trigger does not turn it on', () => {
    const result = activateSkills(
      skills,
      { message: 'An invoice.' },
      { toggles: { billing: false, zeta: false } },
    )
    const states = Object.fromEntries(result.map(a => [a.skill.name, a.state]))
    expect(states['billing']).toBe('off')
    expect(states['zeta']).toBe('off')
  })

  it('keeps a pinned skill on, also when the user toggles it off', () => {
    const result = activateSkills(skills, {}, { toggles: { 'house-style': false } })
    expect(result.find(a => a.skill.name === 'house-style')?.state).toBe('pinned')
  })

  it('lets an admin pin a skill by name', () => {
    const result = activateSkills(skills, {}, { pinned: ['admin'], toggles: { admin: false } })
    expect(result.find(a => a.skill.name === 'admin')?.state).toBe('pinned')
  })

  it('turns off the skills that are off by default, until the user toggles them on', () => {
    const settings = { defaultOn: false, toggles: { zeta: true } }
    const states = Object.fromEntries(
      activateSkills(skills, { files: ['a.pdf'] }, settings).map(a => [a.skill.name, a.state]),
    )
    expect(states).toEqual({
      admin: 'off',
      billing: 'off',
      'house-style': 'pinned',
      pdf: 'off',
      zeta: 'available',
    })
  })
})

describe('progressive disclosure', () => {
  const activations = activateSkills(skills, { files: ['a.pdf'] }, { toggles: { zeta: false } })

  it('lists the name and the description of each skill that is on, and no body', () => {
    const index = skillIndex(activations)
    expect(index).toBe(
      [
        `Skills: call ${LOAD_SKILL_TOOL} with the name of a skill to read its instructions.`,
        '- admin: Admin.',
        '- billing: Billing.',
        '- house-style: Style.',
        '- pdf: PDF.',
      ].join('\n'),
    )
    expect(index).not.toContain('body')
  })

  it('gives an empty index when no skill is on', () => {
    expect(skillIndex([])).toBe('')
  })

  it('gives the full text of the pinned and the triggered skills', () => {
    expect(activeSkillsText(activations)).toBe(
      [
        '<skill name="house-style">\nStyle body.\n</skill>',
        '<skill name="pdf">\nPDF body.\n</skill>',
      ].join('\n\n'),
    )
  })

  it('defines the load_skill tool', () => {
    const tool = loadSkillTool()
    expect(tool.name).toBe('load_skill')
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name of the skill.' },
        file: {
          type: 'string',
          description: 'A file of the skill folder. Leave it out to read the skill itself.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    })
  })

  it('loads a skill, with the list of its files', () => {
    expect(loadSkill(activations, { name: 'billing' })).toEqual({
      ok: true,
      text: `<skill name="billing">\nBilling body.\n</skill>\n\nFiles: rates.md. Call ${LOAD_SKILL_TOOL} with "file" to read one.`,
    })
  })

  it('loads a file of a skill', () => {
    expect(loadSkill(activations, { name: 'billing', file: 'rates.md' })).toEqual({
      ok: true,
      text: 'Rates.',
    })
  })

  it('refuses a skill that is off or unknown, a missing file and bad arguments', () => {
    expect(loadSkill(activations, { name: 'zeta' }).ok).toBe(false)
    expect(loadSkill(activations, { name: 'nope' }).ok).toBe(false)
    expect(loadSkill(activations, { name: 'billing', file: 'x.md' }).ok).toBe(false)
    expect(loadSkill(activations, { file: 'x.md' }).ok).toBe(false)
    expect(loadSkill(activations, 'billing').ok).toBe(false)
  })
})

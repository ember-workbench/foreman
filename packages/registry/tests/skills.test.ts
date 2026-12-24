import { describe, expect, it } from 'vitest'
import { InvalidSkillError } from '@foreman-ts/skills'
import type { Skill } from '@foreman-ts/skills'
import { MemoryRecordStore, Registry, skillOf } from '../src/index.ts'

const pdf: Skill = {
  name: 'pdf',
  description: 'Reads PDF files.',
  'allowed-tools': 'read bash',
  tools: ['read'],
  triggers: [{ glob: '**/*.pdf' }],
  pinned: true,
  body: 'Use pdftotext.',
}

describe('the registry and the skill model', () => {
  it('registers a skill of @foreman-ts/skills, and gives it back as a skill', async () => {
    const registry = new Registry({ store: new MemoryRecordStore() })
    const record = await registry.putSkill(pdf)
    expect(record.attributes).toMatchObject({
      name: 'pdf',
      tools: ['read', 'bash'],
      pinned: true,
      version: 1,
      enabled: true,
    })
    expect(skillOf(record)).toEqual({
      name: 'pdf',
      description: 'Reads PDF files.',
      tools: ['read', 'bash'],
      triggers: [{ glob: '**/*.pdf' }],
      pinned: true,
      body: 'Use pdftotext.',
    })
    expect(await registry.skills()).toEqual([skillOf(record)])
    expect((await registry.putSkill({ ...pdf, body: 'New.' })).attributes.version).toBe(2)
  })

  it('refuses a skill that is not valid', async () => {
    const registry = new Registry()
    await expect(
      registry.putSkill({ name: 'Bad Name', description: 'x', body: '' }),
    ).rejects.toBeInstanceOf(InvalidSkillError)
  })

  it('leaves out the empty fields of a small skill', async () => {
    const registry = new Registry()
    const small = { name: 'a', description: 'A.', body: '' }
    const record = await registry.putSkill(small)
    expect(record.attributes).toMatchObject({ tools: [], triggers: [], pinned: false })
    expect(skillOf(record)).toStrictEqual(small)
  })

  it('gives only the enabled skills', async () => {
    const registry = new Registry()
    const record = await registry.putSkill(pdf)
    await registry.update('skill', record.id, {
      data: { type: 'skill', attributes: { enabled: false } },
    })
    expect(await registry.skills()).toEqual([])
  })
})

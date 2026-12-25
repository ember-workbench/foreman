import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type * as fs from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeSkillFolder } from '../src/index.ts'
import { removeDir, tempDir } from './helpers.ts'

// The rename of the new folder fails here. A real file system does this for example when a
// different process holds the target.
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof fs>()
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (from.includes('.new-') && blocked) throw new Error('EBUSY')
      return real.rename(from, to)
    },
  }
})
let blocked = false

let dir = ''
afterEach(() => removeDir(dir))

describe('writeSkillFolder with a rename that fails', () => {
  it('puts the old folder back', async () => {
    dir = await tempDir('rename')
    const skill = { name: 'x', description: 'X.', body: 'Old.\n' }
    blocked = false
    await writeSkillFolder(join(dir, 'x'), skill)
    await writeSkillFolder(join(dir, 'x'), skill)
    expect(await readdir(dir)).toEqual(['x'])
    blocked = true
    await expect(writeSkillFolder(join(dir, 'x'), { ...skill, body: 'New.\n' })).rejects.toThrow(
      'EBUSY',
    )
    expect(await readdir(dir)).toEqual(['x'])
    expect(await readFile(join(dir, 'x', 'SKILL.md'), 'utf8')).toContain('Old.')
  })

  it('leaves nothing when there is no old folder', async () => {
    dir = await tempDir('rename')
    blocked = true
    const skill = { name: 'x', description: 'X.', body: '' }
    await expect(writeSkillFolder(join(dir, 'x'), skill)).rejects.toThrow('EBUSY')
    expect(await readdir(dir)).toEqual([])
  })
})

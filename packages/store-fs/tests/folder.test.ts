import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InvalidSkillError } from '@foreman-ts/skills'
import { skillStoreContract } from '@foreman-ts/skills/contract'
import { folderSkillStore, readSkillFolder, writeSkillFolder } from '../src/index.ts'
import { removeDir, tempDir } from './helpers.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(removeDir))
})
async function fresh() {
  const dir = await tempDir('folder')
  dirs.push(dir)
  return dir
}

describe('folderSkillStore', () => {
  for (const c of skillStoreContract({
    writable: true,
    versions: false,
    async create(seed) {
      const store = folderSkillStore({ dir: await fresh() })
      for (const skill of seed) await store.put(skill)
      return store
    },
  })) {
    it(c.name, c.run)
  }

  it('writes each skill as a folder with SKILL.md and its files', async () => {
    const dir = await fresh()
    const store = folderSkillStore({ dir })
    await store.put({
      name: 'pdf',
      description: 'PDF.',
      body: 'Body.\n',
      files: { 'scripts/run.sh': 'echo\n' },
    })
    expect(await readFile(join(dir, 'pdf', 'SKILL.md'), 'utf8')).toBe(
      '---\nname: pdf\ndescription: PDF.\n---\n\nBody.\n',
    )
    expect(await readFile(join(dir, 'pdf', 'scripts', 'run.sh'), 'utf8')).toBe('echo\n')
  })

  it('reads a skill folder that a person wrote, and ignores folders with no SKILL.md', async () => {
    const dir = await fresh()
    await mkdir(join(dir, 'hello', 'refs'), { recursive: true })
    await mkdir(join(dir, 'not-a-skill'))
    await writeFile(join(dir, 'README.md'), 'A file at the root.')
    await writeFile(
      join(dir, 'hello', 'SKILL.md'),
      '---\nname: hello\ndescription: Hi.\n---\nHi.\n',
    )
    await writeFile(join(dir, 'hello', 'refs', 'a.md'), 'A')
    const store = folderSkillStore({ dir })
    expect((await store.list()).map(item => item.name)).toEqual(['hello'])
    expect((await store.get('hello'))?.skill).toEqual({
      name: 'hello',
      description: 'Hi.',
      body: 'Hi.\n',
      files: { 'refs/a.md': 'A' },
    })
  })

  it('refuses a SKILL.md with a name that is not the name of its folder', async () => {
    const dir = await fresh()
    await mkdir(join(dir, 'one'))
    await writeFile(join(dir, 'one', 'SKILL.md'), '---\nname: two\ndescription: D.\n---\n')
    await expect(folderSkillStore({ dir }).get('one')).rejects.toThrow(InvalidSkillError)
    await expect(folderSkillStore({ dir }).list()).rejects.toThrow(InvalidSkillError)
  })

  it('makes the folder when it does not exist', async () => {
    const dir = join(await fresh(), 'deep', 'skills')
    const store = folderSkillStore({ dir })
    expect(await store.list()).toEqual([])
    await store.put({ name: 'a', description: 'A.', body: '' })
    expect(await readdir(dir)).toEqual(['a'])
  })

  it('reads and writes one skill folder', async () => {
    const dir = join(await fresh(), 'x')
    const skill = { name: 'x', description: 'X.', body: 'B', files: { 'a/b.txt': 'AB' } }
    await writeSkillFolder(dir, skill)
    expect(await readSkillFolder(dir)).toEqual(skill)
  })

  it('leaves no temporary folder when a write fails, and keeps the old skill', async () => {
    const dir = await fresh()
    const store = folderSkillStore({ dir })
    const skill = { name: 'x', description: 'X.', body: 'Old.\n' }
    await store.put(skill)
    // `a` cannot be a file and a folder.
    await expect(store.put({ ...skill, files: { a: '1', 'a/b': '2' } })).rejects.toThrow()
    expect(await readdir(dir)).toEqual(['x'])
    expect((await store.get('x'))?.skill).toEqual(skill)
  })

  it('does not follow a symbolic link to a skill folder', async () => {
    const outside = await fresh()
    const dir = await fresh()
    const skill = { name: 'x', description: 'X.', body: '' }
    await folderSkillStore({ dir: outside }).put(skill)
    await symlink(join(outside, 'x'), join(dir, 'x'))
    const store = folderSkillStore({ dir })
    expect(await store.list()).toEqual([])
    expect(await store.get('x')).toBeUndefined()
    expect(await store.delete('x')).toBe(false)
  })

  it('ignores a symbolic link in a skill folder', async () => {
    const dir = await fresh()
    const store = folderSkillStore({ dir })
    await store.put({ name: 'x', description: 'X.', body: '' })
    await writeFile(join(dir, 'secret.txt'), 'secret')
    await symlink(join(dir, 'secret.txt'), join(dir, 'x', 'link.txt'))
    expect((await store.get('x'))?.skill.files).toBeUndefined()
  })

  it('has only version 1, and no skill with a bad name', async () => {
    const dir = await fresh()
    const store = folderSkillStore({ dir })
    await store.put({ name: 'x', description: 'X.', body: '' })
    expect((await store.get('x', { version: 1 }))?.version).toBe(1)
    expect(await store.get('x', { version: 2 })).toBeUndefined()
    expect(await store.get('../x')).toBeUndefined()
    expect(await store.delete('../x')).toBe(false)
  })

  it('reads and deletes nothing outside its folder', async () => {
    const parent = await fresh()
    const outside = { name: 'y', description: 'Y.', body: '' }
    await folderSkillStore({ dir: parent }).put(outside)
    const store = folderSkillStore({ dir: join(parent, 'skills') })
    await store.put({ name: 'x', description: 'X.', body: '' })
    expect(await store.get('../y')).toBeUndefined()
    expect(await store.delete('../y')).toBe(false)
    expect(await readdir(join(parent, 'y'))).toEqual(['SKILL.md'])
  })
})

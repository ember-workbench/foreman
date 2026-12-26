import { execFileSync } from 'node:child_process'
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { skillStoreContract } from '@foreman-ts/skills/contract'
import { SkillStoreError } from '@foreman-ts/skills'
import { gitSkillStore } from '../src/index.ts'
import { gitLog, removeDir, tempDir, tempRepo } from './helpers.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(removeDir))
})
async function fresh() {
  const dir = await tempRepo()
  dirs.push(dir)
  return dir
}

describe('gitSkillStore', () => {
  for (const c of skillStoreContract({
    writable: true,
    versions: true,
    async create(seed) {
      const store = await gitSkillStore({ dir: await fresh() })
      for (const skill of seed) await store.put(skill)
      return store
    },
  })) {
    it(c.name, c.run)
  }

  it('makes one commit for each change, and none for the same content', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    await store.put({ name: 'a', description: 'A.', body: 'One.' })
    await store.put({ name: 'a', description: 'A.', body: 'One.' })
    await store.put({ name: 'a', description: 'A.', body: 'Two.' })
    await store.delete('a')
    expect(gitLog(dir)).toEqual(['Delete skill a', 'Update skill a', 'Add skill a'])
  })

  it('keeps skills in a folder of the repository, and does not commit other files', async () => {
    const dir = await fresh()
    await writeFile(join(dir, 'other.txt'), 'other')
    const store = await gitSkillStore({ dir, folder: 'skills' })
    await store.put({ name: 'a', description: 'A.', body: '' })
    const files = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' })
    expect(files).toBe('skills/a/SKILL.md\n')
  })

  it('uses the author of the options', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({
      dir,
      author: { name: 'Skill Bot', email: 'bot@example.com' },
    })
    await store.put({ name: 'a', description: 'A.', body: '' })
    const author = execFileSync('git', ['log', '--format=%an <%ae>'], {
      cwd: dir,
      encoding: 'utf8',
    })
    expect(author.trim()).toBe('Skill Bot <bot@example.com>')
  })

  it('makes a repository with init: true, and refuses a folder that is not a repository', async () => {
    const plain = await tempDir('plain')
    dirs.push(plain)
    await expect(gitSkillStore({ dir: plain })).rejects.toThrow(SkillStoreError)
    const store = await gitSkillStore({
      dir: plain,
      init: true,
      author: { name: 'Bot', email: 'bot@example.com' },
    })
    await store.put({ name: 'a', description: 'A.', body: '' })
    expect(gitLog(plain)).toEqual(['Add skill a'])
  })

  it('runs puts at the same time one after the other', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    await Promise.all(
      ['a', 'b', 'c', 'd'].map(name => store.put({ name, description: 'X.', body: name })),
    )
    expect((await store.list()).map(item => item.name)).toEqual(['a', 'b', 'c', 'd'])
    expect(gitLog(dir)).toHaveLength(4)
  })

  const skillA = { name: 'a', description: 'A.', body: 'One.\n' }

  it('reads an old version from a folder with a slash at the end', async () => {
    for (const folder of ['skills/', './']) {
      const store = await gitSkillStore({ dir: await fresh(), folder })
      await store.put(skillA)
      await store.put({ ...skillA, body: 'Two.\n' })
      expect((await store.get('a', { version: 1 }))?.skill).toEqual(skillA)
    }
  })

  it('does not count a delete as a version in a folder with letters that are not ASCII', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir, folder: 'compétences' })
    await store.put(skillA)
    await store.delete('a')
    await store.put(skillA)
    expect((await store.versions('a')).map(item => item.version)).toEqual([1, 2])
  })

  it('commits the skill when the commit of the put before it failed', async () => {
    const dir = await fresh()
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    await mkdir(join(dir, '.git', 'hooks'), { recursive: true })
    await writeFile(hook, '#!/bin/sh\necho "no tests" >&2\nexit 1\n')
    await chmod(hook, 0o755)
    const store = await gitSkillStore({ dir })
    await expect(store.put(skillA)).rejects.toThrow('git commit failed: no tests')
    await writeFile(hook, '#!/bin/sh\nexit 0\n')
    expect((await store.put(skillA)).version).toBe(1)
    expect(gitLog(dir)).toHaveLength(1)
  })

  it('gives a skill that did not change when a different process holds the index', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    const first = await store.put(skillA)
    await writeFile(join(dir, '.git', 'index.lock'), '')
    expect(await store.put(skillA)).toEqual(first)
  })

  it('gives a skill that did not change when git ignores its folder', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    const first = await store.put(skillA)
    await writeFile(join(dir, '.gitignore'), 'a/\n')
    expect(await store.put(skillA)).toEqual(first)
    expect(gitLog(dir)).toHaveLength(1)
  })

  it('leaves a symbolic link out of an old version, as it does for the current one', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    await store.put(skillA)
    await symlink('/etc/hostname', join(dir, 'a', 'link'))
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'Add a link'], { cwd: dir })
    expect((await store.get('a'))?.skill).toEqual(skillA)
    expect((await store.get('a', { version: 2 }))?.skill).toEqual(skillA)
  })

  it('gives the error of git log in a repository with commits', async () => {
    const dir = await fresh()
    await (await gitSkillStore({ dir })).put(skillA)
    const git = join(dir, 'git.sh')
    await writeFile(git, '#!/bin/sh\ncase "$*" in *log*) exit 3;; esac\nexec git "$@"\n')
    await chmod(git, 0o755)
    const store = await gitSkillStore({ dir, git })
    await expect(store.versions('a')).rejects.toThrow(/git log failed$/)
  })

  it('has no version of a bad name or of a skill that is not there', async () => {
    const dir = await fresh()
    const store = await gitSkillStore({ dir })
    expect(await store.versions('a')).toEqual([])
    expect(await store.versions('../a')).toEqual([])
    expect(await store.get('../a')).toBeUndefined()
    expect(await store.delete('a')).toBe(false)
    await store.put(skillA)
    expect(await store.get('a', { version: 9 })).toBeUndefined()
  })

  it('gives version 1 and the file time for a skill with no commit', async () => {
    const dir = await fresh()
    await mkdir(join(dir, 'a'))
    await writeFile(join(dir, 'a', 'SKILL.md'), '---\nname: a\ndescription: A.\n---\n')
    const store = await gitSkillStore({ dir })
    const found = await store.get('a')
    expect(found?.version).toBe(1)
    expect(Date.parse(found?.updatedAt ?? '')).toBeGreaterThan(Date.now() - 60_000)
  })

  it('names the versions of a repository folder below the root of the repository', async () => {
    const root = await fresh()
    const dir = join(root, 'team')
    await mkdir(dir)
    const store = await gitSkillStore({ dir })
    await store.put(skillA)
    await store.delete('a')
    await store.put(skillA)
    expect(await store.versions('a')).toHaveLength(2)
  })

  it('gives a clear error when the git program is not there', async () => {
    const store = gitSkillStore({ dir: await fresh(), git: 'no-such-git', init: true })
    await expect(store).rejects.toThrow(/^git init failed$/)
  })
})

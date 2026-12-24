import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ReadOnlyStoreError, SkillStoreError } from '@foreman-ts/skills'
import type { Skill } from '@foreman-ts/skills'
import { skillStoreContract } from '@foreman-ts/skills/contract'
import { writeSkillFolder } from '@foreman-ts/store-fs'
import { npmSkillStore } from '../src/npm.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function skill(name: string): Skill {
  return { name, description: `${name}.`, body: '' }
}

async function write(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
}

/** A project with node_modules: one package for each entry of `packages`. */
async function project(
  packages: Record<string, { foreman?: unknown; version?: string; skills?: Skill[] }>,
  deps = Object.keys(packages),
) {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-npm-'))
  dirs.push(dir)
  await write(join(dir, 'package.json'), {
    name: 'app',
    dependencies: Object.fromEntries(deps.map(name => [name, '*'])),
    devDependencies: { typescript: '*' },
  })
  await write(join(dir, 'node_modules', 'typescript', 'package.json'), { name: 'typescript' })
  for (const [name, config] of Object.entries(packages)) {
    const root = join(dir, 'node_modules', name)
    await write(join(root, 'package.json'), {
      name,
      version: config.version ?? '1.0.0',
      ...(config.foreman === undefined ? {} : { foreman: config.foreman }),
    })
    for (const skill of config.skills ?? []) {
      await writeSkillFolder(join(root, 'skills', skill.name), skill)
    }
  }
  return dir
}

describe('npmSkillStore', () => {
  for (const c of skillStoreContract({
    writable: false,
    versions: false,
    async create(seed) {
      const dir = await project({ '@acme/skills': { foreman: { skills: 'skills' }, skills: seed } })
      return npmSkillStore({ dir })
    },
  })) {
    it(c.name, c.run)
  }

  it('reads the skills of each dependency that has a foreman.skills field', async () => {
    const dir = await project({
      '@acme/one': {
        foreman: { skills: ['skills'] },
        version: '2.1.0',
        skills: [{ name: 'one', description: 'One.', body: '' }],
      },
      two: {
        foreman: { skills: 'skills' },
        skills: [{ name: 'two', description: 'Two.', body: '' }],
      },
      plain: {},
    })
    const store = npmSkillStore({ dir })
    expect((await store.list()).map(item => item.name)).toEqual(['one', 'two'])
    expect(await store.sources()).toEqual([
      {
        skill: 'one',
        package: '@acme/one',
        version: '2.1.0',
        path: join(dir, 'node_modules', '@acme/one', 'skills', 'one'),
      },
      {
        skill: 'two',
        package: 'two',
        version: '1.0.0',
        path: join(dir, 'node_modules', 'two', 'skills', 'two'),
      },
    ])
  })

  it('reads only the packages of the options, when they are given', async () => {
    const dir = await project({
      a: { foreman: { skills: 'skills' }, skills: [{ name: 'a', description: 'A.', body: '' }] },
      b: { foreman: { skills: 'skills' }, skills: [{ name: 'b', description: 'B.', body: '' }] },
    })
    const store = npmSkillStore({ dir, packages: ['b'] })
    expect((await store.list()).map(item => item.name)).toEqual(['b'])
  })

  it('refuses two packages with the same skill name', async () => {
    const skills = [{ name: 'same', description: 'S.', body: '' }]
    const dir = await project({
      a: { foreman: { skills: 'skills' }, skills },
      b: { foreman: { skills: 'skills' }, skills },
    })
    await expect(npmSkillStore({ dir }).list()).rejects.toThrow(SkillStoreError)
  })

  it('refuses a skills folder outside the package, and a package that is not installed', async () => {
    const outside = await project({ a: { foreman: { skills: '../..' } } })
    await expect(npmSkillStore({ dir: outside }).list()).rejects.toThrow(SkillStoreError)
    const missing = await project({}, ['not-installed'])
    await expect(npmSkillStore({ dir: missing }).list()).rejects.toThrow(SkillStoreError)
    const bad = await project({}, [])
    await expect(npmSkillStore({ dir: bad, packages: ['../evil'] }).list()).rejects.toThrow(
      SkillStoreError,
    )
  })
  it('reads a list of skills folders, and skips an entry that is not a string', async () => {
    const dir = await project({ a: { foreman: { skills: 'skills' }, skills: [skill('a')] } })
    await write(join(dir, 'node_modules', 'a', 'package.json'), {
      name: 'a',
      foreman: { skills: ['skills', 7, null] },
    })
    expect((await npmSkillStore({ dir }).list()).map(item => item.name)).toEqual(['a'])
  })

  it('ignores a package with no foreman.skills field, or with a field of another type', async () => {
    const dir = await project({
      plain: {},
      odd: { foreman: { skills: 5 } },
      none: { foreman: 'text' },
    })
    expect(await npmSkillStore({ dir }).list()).toEqual([])
  })

  it('leaves out a dev dependency that is not installed, and reads a package once', async () => {
    const dir = await project({ a: { foreman: { skills: 'skills' }, skills: [skill('a')] } })
    await write(join(dir, 'package.json'), {
      name: 'app',
      dependencies: { a: '*' },
      devDependencies: { a: '*', ghost: '*' },
      optionalDependencies: { other: '*' },
    })
    expect((await npmSkillStore({ dir }).sources()).map(item => item.package)).toEqual(['a'])
  })

  it('gives an empty version when the package has none, and sorts the sources by skill', async () => {
    const dir = await project({
      b: { foreman: { skills: 'skills' }, skills: [skill('b')] },
      a: { foreman: { skills: 'skills' }, skills: [skill('a')] },
    })
    await write(join(dir, 'node_modules', 'a', 'package.json'), {
      name: 'a',
      foreman: { skills: 'skills' },
    })
    const sources = await npmSkillStore({ dir }).sources()
    expect(sources.map(item => [item.skill, item.version])).toEqual([
      ['a', ''],
      ['b', '1.0.0'],
    ])
  })

  it('throws SkillStoreError for a project with no package.json, and for JSON that is not valid', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'foreman-npm-'))
    dirs.push(empty)
    await expect(npmSkillStore({ dir: empty }).list()).rejects.toThrow('has no package.json.')
    const broken = await project({ a: {} })
    await write(join(broken, 'node_modules', 'a', 'package.json'), '{ nope')
    await expect(npmSkillStore({ dir: broken }).list()).rejects.toThrow('is not valid JSON.')
  })

  it('refuses to write, and answers only version 1', async () => {
    const dir = await project({ a: { foreman: { skills: 'skills' }, skills: [skill('a')] } })
    const store = npmSkillStore({ dir })
    await expect(store.put(skill('a'))).rejects.toThrow(ReadOnlyStoreError)
    await expect(store.delete('a')).rejects.toThrow(ReadOnlyStoreError)
    expect(await store.get('a', { version: 2 })).toBeUndefined()
    expect(await store.get('a', { version: 1 })).toMatchObject({ version: 1 })
  })
})

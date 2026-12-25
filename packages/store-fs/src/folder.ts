// A skill store on a folder (ADR 0024): `<dir>/<name>/SKILL.md` and the other files of each
// skill. The store has no versions: each skill has version 1.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  InvalidSkillError,
  byName,
  isSkillName,
  parseSkill,
  sameSkill,
  summarize,
} from '@foreman-ts/skills'
import type { Skill, SkillStore, StoredSkill } from '@foreman-ts/skills'
import { fromFolder, toFolder } from '@foreman-ts/skills/skill-md'
import { serial } from './serial'

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function walk(root: string, prefix: string, out: Record<string, string>): Promise<void> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    // A symbolic link can point out of the folder, so the store does not follow it.
    if (entry.isDirectory()) await walk(root, path, out)
    else if (entry.isFile()) out[path] = await readFile(join(root, path), 'utf8')
  }
}

/** Reads one skill folder. The name in `SKILL.md` must be the name of the folder. */
export async function readSkillFolder(dir: string): Promise<Skill> {
  const files: Record<string, string> = {}
  await walk(dir, '', files)
  const skill = fromFolder(files, { path: join(dir, 'SKILL.md') })
  const folder = dir
    .split(/[\\/]/)
    .filter(part => part !== '')
    .at(-1)
  if (skill.name !== folder) {
    throw new InvalidSkillError(
      [{ path: '/name', message: `must be the name of the folder, "${folder}"` }],
      join(dir, 'SKILL.md'),
    )
  }
  return skill
}

/** Writes one skill folder. It replaces the folder, so files that the skill does not have go. */
export async function writeSkillFolder(dir: string, input: Skill): Promise<void> {
  const skill = parseSkill(input, dir)
  const parent = dirname(dir)
  const id = randomUUID()
  const fresh = join(parent, `.${skill.name}.new-${id}`)
  const old = join(parent, `.${skill.name}.old-${id}`)
  try {
    for (const [path, text] of Object.entries(toFolder(skill))) {
      const target = join(fresh, ...path.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text, 'utf8')
    }
    await replaceFolder(dir, fresh, old)
  } catch (error) {
    await rm(fresh, { recursive: true, force: true })
    throw error
  }
}

/** Puts the folder `fresh` at `dir`. When that fails, the old folder goes back to `dir`. */
async function replaceFolder(dir: string, fresh: string, old: string): Promise<void> {
  const had = await exists(dir)
  if (had) await rename(dir, old)
  try {
    await rename(fresh, dir)
  } catch (error) {
    if (had) await rename(old, dir)
    throw error
  }
  if (had) await rm(old, { recursive: true, force: true })
}

export interface FolderSkillStoreOptions {
  /** The folder that holds one folder for each skill. The store makes it when it is missing. */
  dir: string
}

export interface FolderSkillStore extends SkillStore {
  readonly dir: string
}

/** True for a folder (not a symbolic link to one) with a valid name and a `SKILL.md` file. */
export async function hasSkill(dir: string, name: string): Promise<boolean> {
  if (!isSkillName(name)) return false
  const folder = await lstat(join(dir, name)).catch(() => undefined)
  return folder?.isDirectory() === true && exists(join(dir, name, 'SKILL.md'))
}

async function readStored(dir: string, name: string): Promise<StoredSkill | undefined> {
  if (!(await hasSkill(dir, name))) return undefined
  const folder = join(dir, name)
  const skill = await readSkillFolder(folder)
  const { mtime } = await stat(join(folder, 'SKILL.md'))
  return { skill, version: 1, updatedAt: mtime.toISOString() }
}

/** The names of the skill folders: folders with a valid name and a `SKILL.md` file. */
export async function skillFolderNames(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return []
  const names: string[] = []
  for (const name of await readdir(dir)) if (await hasSkill(dir, name)) names.push(name)
  return names.sort()
}

/** Makes a store on a folder. */
export function folderSkillStore(options: FolderSkillStoreOptions): FolderSkillStore {
  const { dir } = options
  const queue = serial()
  return {
    dir,
    capabilities: { writable: true },

    async list() {
      const names = await skillFolderNames(dir)
      const stored = await Promise.all(names.map(name => readStored(dir, name)))
      return stored
        .filter((item): item is StoredSkill => item !== undefined)
        .map(summarize)
        .sort(byName)
    },

    async get(name, query) {
      if (query?.version !== undefined && query.version !== 1) return undefined
      return readStored(dir, name)
    },

    put(input) {
      return queue(async () => {
        const skill = parseSkill(input, 'folder store')
        const now = await readStored(dir, skill.name)
        if (now && sameSkill(now.skill, skill)) return now
        await mkdir(dir, { recursive: true })
        await writeSkillFolder(join(dir, skill.name), skill)
        return (await readStored(dir, skill.name)) as StoredSkill
      })
    },

    delete(name) {
      return queue(async () => {
        if (!(await hasSkill(dir, name))) return false
        await rm(join(dir, name), { recursive: true, force: true })
        return true
      })
    },
  }
}

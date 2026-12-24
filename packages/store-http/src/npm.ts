// Skills from npm packages that are installed in node_modules (ADR 0024). Node only. A
// package gives skills with a `foreman.skills` field in its package.json: a folder (or a list
// of folders) that holds skill folders, relative to the package. The store is read-only.
import { readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { ReadOnlyStoreError, SkillStoreError, byName, summarize } from '@foreman-ts/skills'
import type { SkillStore, StoredSkill } from '@foreman-ts/skills'
import { readSkillFolder, skillFolderNames } from '@foreman-ts/store-fs'

export interface NpmSkillStoreOptions {
  /** The folder of the project: it has package.json and node_modules. */
  dir: string
  /**
   * The packages to read. The default is the dependencies, the dev dependencies and the
   * optional dependencies of the project. A dev or optional dependency that is not installed
   * is left out; another package that is not installed is an error.
   */
  packages?: string[]
}

/** Where a skill comes from. */
export interface NpmSkillSource {
  skill: string
  package: string
  /** The version of the package. */
  version: string
  /** The folder of the skill. */
  path: string
}

export interface NpmSkillStore extends SkillStore {
  /** The package of each skill, in skill name order. */
  sources(): Promise<NpmSkillSource[]>
}

const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch (error) {
    throw new SkillStoreError(`${path} is not valid JSON.`, { cause: error })
  }
}

function keys(value: unknown): string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value) : []
}

type Found = Map<string, { stored: StoredSkill; source: NpmSkillSource }>

/** The folders of `foreman.skills`: the path of the field, or each string of its list. */
function skillsFolders(manifest: Record<string, unknown>): string[] {
  const field = (manifest['foreman'] as { skills?: unknown } | undefined)?.skills
  const folders = typeof field === 'string' ? [field] : Array.isArray(field) ? field : []
  return folders.filter((folder): folder is string => typeof folder === 'string')
}

function insideRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`)
}

/** Reads the skill folders of one skills folder into `found`. */
async function addSkills(
  found: Found,
  folder: { path: string; package: string; version: string },
): Promise<void> {
  for (const skillName of await skillFolderNames(folder.path)) {
    const skillPath = join(folder.path, skillName)
    const other = found.get(skillName)
    if (other) {
      throw new SkillStoreError(
        `The packages "${other.source.package}" and "${folder.package}" both have the skill "${skillName}".`,
      )
    }
    const skill = await readSkillFolder(skillPath)
    const { mtime } = await stat(join(skillPath, 'SKILL.md'))
    found.set(skillName, {
      stored: { skill, version: 1, updatedAt: mtime.toISOString() },
      source: {
        skill: skillName,
        package: folder.package,
        version: folder.version,
        path: skillPath,
      },
    })
  }
}

/** Reads the skills of one installed package. A package that is not required may be missing. */
async function addPackage(
  found: Found,
  dir: string,
  pkg: { name: string; required: boolean },
): Promise<void> {
  const { name, required } = pkg
  if (!PACKAGE_NAME.test(name)) throw new SkillStoreError(`"${name}" is not a package name.`)
  const root = resolve(dir, 'node_modules', name)
  const manifest = await readJson(join(root, 'package.json'))
  if (!manifest) {
    if (required) throw new SkillStoreError(`The package "${name}" is not installed.`)
    return
  }
  const version = typeof manifest['version'] === 'string' ? manifest['version'] : ''
  for (const folder of skillsFolders(manifest)) {
    const path = resolve(root, folder)
    if (!insideRoot(path, root)) {
      throw new SkillStoreError(
        `The skills folder "${folder}" of "${name}" is outside the package.`,
      )
    }
    await addSkills(found, { path, package: name, version })
  }
}

/** Makes a read-only store of the skills in the installed packages of a project. */
export function npmSkillStore(options: NpmSkillStoreOptions): NpmSkillStore {
  async function packages(): Promise<{ name: string; required: boolean }[]> {
    if (options.packages) return options.packages.map(name => ({ name, required: true }))
    const project = await readJson(join(options.dir, 'package.json'))
    if (!project) throw new SkillStoreError(`${options.dir} has no package.json.`)
    const required = keys(project['dependencies'])
    const optional = [...keys(project['devDependencies']), ...keys(project['optionalDependencies'])]
    return [
      ...required.map(name => ({ name, required: true })),
      ...optional.filter(name => !required.includes(name)).map(name => ({ name, required: false })),
    ]
  }

  async function scan(): Promise<Found> {
    const found: Found = new Map()
    for (const pkg of await packages()) await addPackage(found, options.dir, pkg)
    return found
  }

  return {
    capabilities: { writable: false },

    async list() {
      return [...(await scan()).values()].map(item => summarize(item.stored)).sort(byName)
    },

    async get(name, query) {
      if (query?.version !== undefined && query.version !== 1) return undefined
      return (await scan()).get(name)?.stored
    },

    async put() {
      throw new ReadOnlyStoreError('npm')
    },

    async delete() {
      throw new ReadOnlyStoreError('npm')
    },

    async sources() {
      return [...(await scan()).values()]
        .map(item => item.source)
        .sort((a, b) => byName({ name: a.skill }, { name: b.skill }))
    },
  }
}

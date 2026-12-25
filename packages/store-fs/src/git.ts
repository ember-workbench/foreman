// A skill store on a git repository (ADR 0024). The files are the same as in the folder
// store. Each change is one commit, and the versions of a skill are the commits that changed
// its folder (a commit that deletes `SKILL.md` is not a version). It runs the `git` CLI.
import { execFile } from 'node:child_process'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { SkillStoreError, byName, isSkillName, parseSkill, sameSkill } from '@foreman-ts/skills'
import type { SkillStore, SkillVersion, StoredSkill } from '@foreman-ts/skills'
import { fromFolder } from '@foreman-ts/skills/skill-md'
import { hasSkill, readSkillFolder, skillFolderNames, writeSkillFolder } from './folder'
import { serial } from './serial'

const run = promisify(execFile)

/** An entry of `git ls-tree` for a file, not for a symbolic link (mode 120000) or a submodule. */
const PLAIN_FILE = /^100\d{3} blob [0-9a-f]+\t([^]+)$/

export interface GitSkillStoreOptions {
  /** The folder of the repository (or a folder in it). The git commands run here. */
  dir: string
  /** The folder of the skills, relative to `dir`. The default is `dir` itself. */
  folder?: string
  /** Run `git init` when `dir` is not in a repository. */
  init?: boolean
  /** The author and the committer of the commits. The default is the git configuration. */
  author?: { name: string; email: string }
  /** The git program. The default is `git`. */
  git?: string
}

export interface GitSkillStore extends SkillStore {
  versions(name: string): Promise<GitSkillVersion[]>
}

type GitSkillVersion = SkillVersion & { commit: string }

interface LogCommit {
  commit: string
  updatedAt: string
  deleted: boolean
}

/** The commits in the output of `git log --name-status`. `deleted`: the commit deletes `skillMd`. */
function commitsIn(log: string, skillMd: string): LogCommit[] {
  const commits: LogCommit[] = []
  for (const line of log.split('\n')) {
    const head = /^commit ([0-9a-f]+) (\S+)$/.exec(line)
    if (head) commits.push({ commit: head[1] ?? '', updatedAt: head[2] ?? '', deleted: false })
    const last = commits.at(-1)
    if (last && line === `D\t${skillMd}`) last.deleted = true
  }
  return commits
}

/** The versions of a skill: its commits, without the commits that delete `SKILL.md`. */
function versionsIn(log: string, skillMd: string): GitSkillVersion[] {
  return commitsIn(log, skillMd)
    .filter(item => !item.deleted)
    .map((item, index) => ({
      version: index + 1,
      commit: item.commit,
      updatedAt: new Date(item.updatedAt).toISOString(),
    }))
}

/** Makes a store on a git repository. It throws `SkillStoreError` when `dir` is not in one. */
export async function gitSkillStore(options: GitSkillStoreOptions): Promise<GitSkillStore> {
  const program = options.git ?? 'git'
  const folder = posix.join(options.folder ?? '.', '.').replace(/(?<=.)\/$/, '')
  const root = join(options.dir, folder)
  const queue = serial()
  const identity = options.author
    ? ['-c', `user.name=${options.author.name}`, '-c', `user.email=${options.author.email}`]
    : []

  async function git(args: string[], config: string[] = []): Promise<string> {
    try {
      const { stdout } = await run(program, [...config, ...args], {
        cwd: options.dir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      return stdout
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.trim()
      throw new SkillStoreError(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`, {
        cause: error,
      })
    }
  }

  try {
    await git(['rev-parse', '--is-inside-work-tree'])
  } catch (error) {
    if (!options.init) {
      throw new SkillStoreError(`${options.dir} is not in a git repository.`, { cause: error })
    }
    await mkdir(options.dir, { recursive: true })
    await git(['init', '-q'])
  }
  const prefix = (await git(['rev-parse', '--show-prefix'])).trim()
  const rel = (name: string) => (folder === '.' ? name : `${folder}/${name}`)

  const hasCommit = () =>
    git(['rev-parse', '--verify', '-q', 'HEAD']).then(
      () => true,
      () => false,
    )

  async function versionsOf(name: string): Promise<GitSkillVersion[]> {
    if (!isSkillName(name)) return []
    let out: string
    try {
      out = await git(
        [
          'log',
          '--reverse',
          '--no-renames',
          '--name-status',
          '--format=commit %H %cI',
          '--',
          `${rel(name)}/`,
        ],
        // Without this, git writes a path that is not ASCII with quotes and escapes.
        ['-c', 'core.quotePath=false'],
      )
    } catch (error) {
      // A repository with no commit has no log.
      if (await hasCommit()) throw error
      return []
    }
    return versionsIn(out, posix.join(prefix, rel(name), 'SKILL.md'))
  }

  async function readAt(commit: string, name: string) {
    const list = await git(['ls-tree', '-r', '-z', commit, '--', `${rel(name)}/`])
    const files: Record<string, string> = {}
    const base = `${rel(name)}/`
    for (const entry of list.split('\0')) {
      const [, path] = PLAIN_FILE.exec(entry) ?? []
      if (path === undefined) continue
      files[path.slice(base.length)] = await git(['cat-file', 'blob', `${commit}:./${path}`])
    }
    return fromFolder(files, { path: `${rel(name)}/SKILL.md` })
  }

  async function current(name: string): Promise<StoredSkill | undefined> {
    if (!(await hasSkill(root, name))) return undefined
    const path = join(root, name)
    const skill = await readSkillFolder(path)
    const last = (await versionsOf(name)).at(-1)
    if (last) return { skill, version: last.version, updatedAt: last.updatedAt }
    const { mtime } = await stat(join(path, 'SKILL.md'))
    return { skill, version: 1, updatedAt: mtime.toISOString() }
  }

  /** True when a file of the skill is not in the last commit. It takes no lock in the repository. */
  async function isDirty(name: string): Promise<boolean> {
    const args = ['status', '--porcelain', '--untracked-files=all', '--', rel(name)]
    return (await git(args, ['--no-optional-locks'])).trim() !== ''
  }

  async function commit(name: string, message: string): Promise<void> {
    await git(['add', '-A', '--', rel(name)])
    const staged = await git(['diff', '--cached', '--name-only', '--', rel(name)])
    if (staged.trim() === '') return
    await git(['commit', '-q', '-m', message, '--', rel(name)], identity)
  }

  return {
    capabilities: { writable: true },

    async list() {
      const names = await skillFolderNames(root)
      const items = await Promise.all(names.map(current))
      return items
        .filter((item): item is StoredSkill => item !== undefined)
        .map(({ skill, version, updatedAt }) => ({
          name: skill.name,
          description: skill.description,
          version,
          updatedAt,
        }))
        .sort(byName)
    },

    async get(name, query) {
      if (query?.version === undefined) return current(name)
      const found = (await versionsOf(name)).find(item => item.version === query.version)
      if (!found) return undefined
      return {
        skill: await readAt(found.commit, name),
        version: found.version,
        updatedAt: found.updatedAt,
      }
    },

    put(input) {
      return queue(async () => {
        const skill = parseSkill(input, 'git store')
        const now = await current(skill.name)
        if (now && sameSkill(now.skill, skill)) {
          // The files can be the same with no commit: the commit of an earlier put failed.
          if (!(await isDirty(skill.name))) return now
        } else {
          await mkdir(root, { recursive: true })
          await writeSkillFolder(join(root, skill.name), skill)
        }
        await commit(skill.name, `${now ? 'Update' : 'Add'} skill ${skill.name}`)
        return (await current(skill.name)) as StoredSkill
      })
    },

    delete(name) {
      return queue(async () => {
        if (!(await current(name))) return false
        await rm(join(root, name), { recursive: true, force: true })
        await commit(name, `Delete skill ${name}`)
        return true
      })
    },

    versions: versionsOf,
  }
}

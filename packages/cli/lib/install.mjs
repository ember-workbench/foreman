// The npm packages of `add` (lib/copy.mjs): which ones to install into the app, and with which
// package manager.
//
// This file is the same in each Ember Workbench library. Change the copy in each repo together.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * The version of `^1.2.3`, `~1.2.3` or `1.2.3-beta.1`, as the parts that semver compares in order:
 * [1, 2, 3, 'beta', '1']. A release ends in `~`, which is after the text of each prerelease.
 * Undefined for a range with no order: `workspace:`, `file:`, a tag, or a snapshot (0.0.0-<tag>).
 */
function versionParts(range) {
  const match = range.match(/^[\^~]?(?!0\.0\.0-)(\d+)\.(\d+)\.(\d+)(?:-([\da-z.-]+))?$/i)
  if (!match) return undefined
  const [, major, minor, patch, prerelease = '~'] = match
  return [...[major, minor, patch].map(Number), ...prerelease.split('.')]
}

/** Semver's order of two parts that differ: a number is before text, and is compared by value. */
function partBefore(a, b) {
  const [aIsNumber, bIsNumber] = [a, b].map(part => /^\d+$/.test(part))
  if (aIsNumber && bIsNumber) return Number(a) < Number(b)
  return aIsNumber === bIsNumber ? a < b : aIsNumber
}

/** Whether version `a` is before `b`. */
function older(a, b) {
  const at = a.findIndex((part, i) => part !== b[i])
  if (at === -1) return a.length < b.length
  return at < b.length && partBefore(a[at], b[at])
}

/** The npm packages: the missing ones, and a package of this repo when the app's range is older. */
export function specsToInstall(items, declared, manifest) {
  const workspace = new Set(manifest.workspace ?? [])
  const isNeeded = name => {
    const have = declared[name]
    if (have === undefined) return true
    const ours = versionParts(manifest.dependencies[name])
    const theirs = versionParts(have)
    return workspace.has(name) && ours && theirs && older(theirs, ours)
  }
  const needed = new Set(items.flatMap(name => manifest.items[name].dependencies))
  return [...needed]
    .sort()
    .filter(isNeeded)
    .map(name => `${name}@${manifest.dependencies[name]}`)
}

/** The lockfiles, in the order that a folder with two of them is read, and their package manager. */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]
const PACKAGE_MANAGERS = ['pnpm', 'yarn', 'bun', 'npm']

/** The real path of a folder, with the letter case of the disk. Some Windows disks refuse `native`. */
function realPath(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return realpathSync(path)
  }
}

/** The home folder, or null for a user that has none. */
function homeFolder() {
  try {
    return realPath(homedir())
  } catch {
    return null
  }
}

/**
 * The folders that can name the package manager: the app's folder, then each folder above it up to
 * the root of the Git repo. With no Git repo below the home folder, only the app's folder: a
 * lockfile higher up is not the app's.
 */
function foldersToRepoRoot(cwd) {
  const home = homeFolder()
  const folders = []
  for (let dir = realPath(cwd); dir !== home; dir = dirname(dir)) {
    folders.push(dir)
    if (existsSync(join(dir, '.git'))) return folders
    if (dirname(dir) === dir) break
  }
  return [cwd]
}

/** `packageManager` of the package.json in a folder, or '' when there is none that is valid. */
function packageManagerField(folder) {
  try {
    return String(JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).packageManager)
  } catch {
    return ''
  }
}

/** The package manager that a folder names: with its lockfile, else in its package.json. */
function packageManagerOf(folder) {
  const lockfile = LOCKFILES.find(([file]) => existsSync(join(folder, file)))
  if (lockfile) return lockfile[1]
  const field = packageManagerField(folder)
  return PACKAGE_MANAGERS.find(name => field.startsWith(`${name}@`))
}

/** The package manager of the app: the nearest one that a folder of its repo names, else npm. */
export function packageManager(cwd) {
  for (const folder of foldersToRepoRoot(cwd)) {
    const name = packageManagerOf(folder)
    if (name) return name
  }
  return 'npm'
}

/**
 * How to run the install. Windows needs a shell to run `pnpm.cmd` and the like, and cmd.exe
 * treats a bare `^` as an escape, so `lucide@^0.474.0` would install exactly 0.474.0: quoted,
 * it stays a range.
 */
export function installCommand(pm, specs, platform = process.platform) {
  const windows = platform === 'win32'
  return {
    command: pm,
    args: [pm === 'npm' ? 'install' : 'add', ...(windows ? specs.map(spec => `"${spec}"`) : specs)],
    shell: windows,
  }
}

/** Installs the packages into the app, and shows the output of the package manager. */
export function installPackages(pm, specs, cwd) {
  const { command, args, shell } = installCommand(pm, specs)
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell })
  if (result.status !== 0) throw new Error(`${pm} could not install ${specs.join(' ')}`)
}

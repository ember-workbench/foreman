// The package manager and the prompt of `add`. They are a part of the copy engine (lib/copy.mjs).
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

/** The package manager the lockfile names, as shadcn picks it. */
export function packageManager(cwd) {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun'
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

export function defaultInstall(pm, specs, cwd) {
  const { command, args, shell } = installCommand(pm, specs)
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell })
  if (result.status !== 0) throw new Error(`${pm} could not install ${specs.join(' ')}`)
}

export async function defaultConfirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} (y/N) `)).trim())
  } finally {
    rl.close()
  }
}

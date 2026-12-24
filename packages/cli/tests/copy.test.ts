// `foreman add` and `foreman list` copy the source of the Ember components into an app. They
// run the copy engine (lib/copy.mjs) on a registry that the test builds from the source.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildRegistry } from '../lib/build-registry.mjs'
import plugin from '../src/workbench.ts'
import { run, testServer } from './helpers.ts'

const pkg = join(import.meta.dirname, '..')
const registryDir = mkdtempSync(join(tmpdir(), 'foreman-registry-'))
// The engine is JavaScript, so TypeScript reads each option of buildRegistry as required.
buildRegistry({
  configFile: join(pkg, 'copy.config.json'),
  outDir: registryDir,
  config: undefined,
  root: undefined,
  version: undefined,
})

/** A new app folder with a package.json. */
function app(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'foreman-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  return cwd
}

describe('the copy commands', () => {
  it('lists the components that add copies', async () => {
    const result = await run(testServer(), ['list'], { copy: { registryDir } })
    expect(result.code).toBe(0)
    expect(result.stdout.split('\n')).toEqual(
      expect.arrayContaining(['chat', 'thread', 'voice-button', 'launcher', 'inspector', 'styles']),
    )
  })

  it('copies a component and the files that it imports into app/foreman', async () => {
    const cwd = app()
    const installs: { pm: string; specs: string[] }[] = []
    const result = await run(testServer(), ['add', 'markdown'], {
      cwd,
      copy: { registryDir, isTTY: false, install: (pm, specs) => installs.push({ pm, specs }) },
    })
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Created app/foreman/chat/markdown.gts')
    expect(readFileSync(join(cwd, 'app/foreman/chat/markdown-view.ts'), 'utf8')).toBe(
      readFileSync(join(pkg, '../ember/src/chat/markdown-view.ts'), 'utf8'),
    )
    expect(existsSync(join(cwd, 'foreman.json'))).toBe(true)
    expect(installs).toEqual([{ pm: 'npm', specs: ['@ember-marquetry/markdown@^1.0.0'] }])
  })

  it('gives the options of add to the copy engine, in their order', async () => {
    const cwd = app()
    const result = await run(testServer(), ['add', '--dry-run', 'turn-bar', '--path', 'app/ui'], {
      cwd,
      copy: { registryDir },
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('create     app/ui/chat/turn-bar.gts')
    expect(existsSync(join(cwd, 'app/ui'))).toBe(false)
  })

  it('shows the usage of the copy engine for add --help', async () => {
    const result = await run(testServer(), ['add', '--help'], { copy: { registryDir } })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Usage: foreman add [components...] [options]')
    expect(result.stdout).toContain('--overwrite')
  })

  it('gives --help of list to the copy engine too', async () => {
    const result = await run(testServer(), ['list', '--help'], { copy: { registryDir } })
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Usage: foreman add [components...] [options]')
  })

  it('points help add at the options of the copy engine', async () => {
    const result = await run(testServer(), ['help', 'add'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Run `foreman add --help` for the options.')
  })

  it('fails with the exit code of the engine for an unknown component', async () => {
    const result = await run(testServer(), ['add', 'chatt'], { cwd: app(), copy: { registryDir } })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Unknown component "chatt". Did you mean: chat?')
  })

  it('says in the help that add and list copy source, and are not the registry commands', async () => {
    const result = await run(testServer(), ['--help'])
    expect(result.stdout).toMatch(/add \[components\.\.\.\] +Copy the source of a Foreman/)
    expect(result.stdout).toMatch(/list +List the components that `foreman add` copies/)
    expect(result.stdout).toContain('foreman <kind> add')
  })

  it('keeps the registry commands of each kind', async () => {
    const server = testServer()
    expect((await run(server, ['tool', 'add', 'search'], { copy: { registryDir } })).code).toBe(0)
    const listed = await run(server, ['tool', 'list'], { copy: { registryDir } })
    expect(listed.code).toBe(0)
    expect(listed.stdout).toContain('search')
    expect(listed.stdout).not.toContain('voice-button')
  })

  it('runs through the workbench plugin', async () => {
    let out = ''
    const code = await plugin.run(['list'], {
      stdout: text => {
        out += text
      },
      copy: { registryDir },
    })
    expect(code).toBe(0)
    expect(out).toContain('speech-indicator')
  })
})

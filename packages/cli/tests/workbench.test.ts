import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import plugin, { WORKBENCH_PLUGIN_VERSION, workbenchPlugin } from '../src/workbench.ts'
import { BASE_URL, TOKEN, fetchOf, testServer } from './helpers.ts'

describe('the workbench plugin', () => {
  it('is the default export and a named export', () => {
    expect(plugin).toBe(workbenchPlugin)
    expect(plugin.name).toBe('foreman')
    expect(plugin.apiVersion).toBe(WORKBENCH_PLUGIN_VERSION)
    expect(plugin.summary).toMatch(/Foreman/)
  })

  it('has the version of the package', () => {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    )
    expect(plugin.version).toBe((pkg as { version: string }).version)
  })

  it('lists the commands of the foreman program, the copy commands included', () => {
    expect(plugin.commands().map(command => command.name)).toEqual([
      'provider',
      'tool',
      'rule',
      'livery',
      'skill',
      'mcp',
      'hook',
      'agent',
      'apply',
      'chat',
      'dev',
      'bridge',
      'eval',
      'whoami',
      'add',
      'list',
    ])
    for (const command of plugin.commands()) expect(command.summary).not.toBe('')
  })

  it('runs a command line of the foreman program', async () => {
    const server = testServer()
    let out = ''
    const code = await plugin.run(['tool', 'add', 'search'], {
      fetch: fetchOf(server),
      stdout: text => {
        out += text
      },
      stderr: text => {
        out += text
      },
      stdin: new PassThrough(),
      env: { FOREMAN_URL: BASE_URL, FOREMAN_TOKEN: TOKEN },
    })
    expect(code).toBe(0)
    expect(out).toContain('Added tool search')
  })
})

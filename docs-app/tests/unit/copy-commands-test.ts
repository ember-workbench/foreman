import { module, test } from 'qunit'

/**
 * The guide names components in its copy commands (`npx @foreman-ts/cli add chat`, `foreman add
 * composer`). These tests hold the guide to the registry of the CLI
 * (packages/cli/registry/manifest.json, which `pnpm build` writes, ADR 0198): each command names
 * components that the CLI has, and the page Copy the source lists each component.
 */
const pages = import.meta.glob<string>('../../app/templates/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
})
const manifests = Object.values(
  import.meta.glob<{ items: Record<string, unknown> }>(
    '../../../packages/cli/registry/manifest.json',
    { import: 'default', eager: true },
  ),
)

/** The names in each copy command of a page. Options, files and comments are not names. */
function copyCommands(source: string): string[][] {
  return [...source.matchAll(/(?:npx @foreman-ts\/cli(?:@\w+)?|foreman) add ([^\n`#]+)/g)].map(
    match => (match[1] ?? '').split(/\s+/).filter(arg => /^[a-z][a-z-]*$/.test(arg)),
  )
}

/** The names in the first column of the component table of a page. */
function tableNames(source: string): string[] {
  const rows = source.split('\n').filter(line => /^\| `[a-z]/.test(line))
  return rows.flatMap(row =>
    [...(row.split('|')[1] ?? '').matchAll(/`([a-z-]+)`/g)].map(m => m[1] ?? ''),
  )
}

module('Unit | copy commands', function () {
  test('the manifest of the CLI is built', function (assert) {
    assert.strictEqual(manifests.length, 1, 'run `pnpm build` to write packages/cli/registry')
  })

  test('each copy command names components that the CLI has', function (assert) {
    const items = manifests[0]?.items ?? {}
    let checked = 0
    for (const [path, source] of Object.entries(pages)) {
      for (const names of copyCommands(source)) {
        for (const name of names) {
          checked += 1
          assert.true(name in items, `${path}: ${name}`)
        }
      }
    }
    assert.true(checked >= 5, `checked ${checked} names`)
  })

  test('the page Copy the source lists each component of the CLI', function (assert) {
    const page = pages['../../app/templates/getting-started/copy.md'] ?? ''
    assert.deepEqual(tableNames(page).sort(), Object.keys(manifests[0]?.items ?? {}).sort())
  })
})

// The site shows the shared Ember Workbench "Works on" rack at the top of #servers: a gem for each
// host of the server packages, the model providers and the SQL skill stores. Its source is
// workbench-works-on.json. `node scripts/workbench-works-on/works-on.mjs` writes it, and
// `--registries` updates the versions.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('the Works on rack is current, and each entry names a package folder of the repo', async () => {
  assert.ok(
    existsSync(new URL('../workbench-works-on.json', import.meta.url)),
    'workbench-works-on.json is missing',
  )
  const { check } = await import('./workbench-works-on/works-on.mjs')
  assert.deepEqual(check(ROOT), [])
})

test('the rack has each server, each model provider and each SQL store of the repo', () => {
  const config = JSON.parse(
    readFileSync(new URL('../workbench-works-on.json', import.meta.url), 'utf8'),
  )
  const paths = config.shelves.flatMap(shelf => shelf.entries.map(entry => entry.path)).sort()
  // foreman-harness, the Ruby core of foreman-rails, has no host of its own, so it is not here.
  // store-sql is here two times: one store runs on SQLite and on Postgres.
  assert.deepEqual(paths, [
    'packages/provider-anthropic',
    'packages/provider-ollama',
    'packages/provider-openai',
    'packages/provider-webllm',
    'packages/server',
    'packages/store-sql',
    'packages/store-sql',
    'python/foreman-fastapi',
    'ruby/foreman-rails',
  ])
})

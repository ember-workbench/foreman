// The promises of the release workflows, checked: nothing publishes on a push or a merge. Only a
// pushed v* tag (release.yml, from the release kit) publishes, after the tag check and the release
// check (ADR 0190).
// pages.yml deploys the site, the guide and the stories, and publishes no package.
//
// The root has no YAML parser, so these tests read the workflow files as text, one top-level key
// or job at a time, with the comments removed. The model is the same test of Marquetry.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const ROOT = join(import.meta.dirname, '..')
const WORKFLOWS = join(ROOT, '.github', 'workflows')
const read = file => readFileSync(join(WORKFLOWS, file), 'utf8')

/** The text without YAML comments (a `#` at the start of a line or after whitespace). */
const uncommented = source =>
  source
    .split('\n')
    .map(line => line.replace(/(^|\s)#.*$/, ''))
    .filter(line => line.trim())
    .join('\n')

const depth = line => line.match(/^ */)[0].length

/** The lines of `key:` at the given indent, up to the next line that is not nested under it. */
function block(source, key, indent = '') {
  const lines = uncommented(source).split('\n')
  const start = lines.findIndex(line => new RegExp(`^${indent}${key}:( |$)`).test(line))
  assert.notEqual(start, -1, `\`${indent}${key}:\` is in the workflow`)
  const end = lines.findIndex((line, i) => i > start && depth(line) <= indent.length)
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** The names directly under a block's key (one indent level deeper). */
const childKeys = (text, indent) =>
  text
    .split('\n')
    .slice(1)
    .map(line => line.match(new RegExp(`^${indent}([\\w-]+):`))?.[1])
    .filter(Boolean)

const job = (source, name) => block(source, name, '  ')

// The commands that put a package on a registry.
const PUBLISHES =
  /\bpnpm (run )?release\b|\bnpm publish\b|\bchangeset publish\b|scripts\/(release-kit\/)?publish\.mjs|\bgem push\b|gh-action-pypi-publish|\btwine\b|\buv publish\b/

test('only the verified tag authorizes the Foreman builds', () => {
  const source = read('release.yml')
  const npm = job(source, 'npm')
  assert.ok(npm.includes("needs.release.outputs.publish == 'true'"))
  assert.ok(npm.includes('build: pnpm build:release'))
  for (const name of ['pypi-build', 'rubygems-build']) {
    const build = job(source, name)
    assert.ok(build.includes('if: *publish'))
    assert.ok(build.includes('prebuild: pnpm prepack:native'))
  }
})

test('the gem build builds foreman-harness before foreman-rails', () => {
  const build = job(read('release.yml'), 'rubygems-build')
  assert.ok(build.indexOf('ruby/foreman-harness') < build.indexOf('ruby/foreman-rails'))
})

test('the PyPI build builds python/foreman-fastapi', () => {
  assert.match(job(read('release.yml'), 'pypi-build'), /python\/foreman-fastapi foreman-fastapi/)
})

test('each action of the release and pages workflows is pinned to a commit', () => {
  for (const file of ['release.yml', 'pages.yml']) {
    const uses = [...uncommented(read(file)).matchAll(/uses: (\S+)/g)].map(m => m[1])
    assert.ok(uses.length > 0, file)
    for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`)
  }
})

test('pages.yml deploys docs/site with the guide and the stories, and publishes nothing', () => {
  const source = read('pages.yml')
  const on = block(source, 'on')
  assert.deepEqual(childKeys(on, '  '), ['push', 'workflow_dispatch', 'workflow_run'])
  assert.match(on, /branches: \[main\]/)
  const pages = job(block(source, 'jobs'), 'pages')
  assert.ok(pages.includes('uses: ember-workbench/release-kit/.github/workflows/pages.yml@'))
  assert.match(pages, /build: pnpm build:pages/)
  assert.match(pages, /directory: docs\/site/)
  assert.match(pages, /cache: false/)
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts['build:pages'], 'pnpm build && pnpm site:build')
})

test('site:build puts the guide and the stories in docs/site, with the /foreman/ bases', () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts
  assert.match(scripts['site:build'], /pnpm guide:build/)
  assert.match(
    scripts['site:build'],
    /FOREMAN_STORIES_BASE=\/foreman\/stories\/ pnpm stories:build/,
  )
  assert.match(scripts['site:build'], /cp -R test-app\/dist-jig docs\/site\/stories/)
})

test('the npm and native builds run the release check first', () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts
  assert.equal(
    scripts['build:release'],
    'node scripts/release-check.mjs && pnpm build && node scripts/legal-files.mjs',
  )
  assert.equal(scripts['prepack:native'], 'node scripts/release-check.mjs')
})

test('no other workflow publishes', () => {
  const others = readdirSync(WORKFLOWS).filter(
    file => /\.ya?ml$/.test(file) && file !== 'release.yml',
  )
  for (const file of others)
    assert.doesNotMatch(uncommented(read(file)), PUBLISHES, `${file} must not publish`)
})

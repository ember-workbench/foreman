// Each published package carries the LICENSE of the root: its `files` list it, the release build
// copies it in (copyLegalFiles), and the release kit refuses a tarball without it.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LEGAL_FILES, ROOT, copyLegalFiles } from './legal-files.mjs'

const packages = readdirSync(join(ROOT, 'packages'))
  .filter(dir => existsSync(join(ROOT, 'packages', dir, 'package.json')))
  .map(dir => JSON.parse(readFileSync(join(ROOT, 'packages', dir, 'package.json'), 'utf8')))
  .filter(manifest => !manifest.private)

test('the legal files are the LICENSE of the root', () => {
  assert.deepEqual(LEGAL_FILES, ['LICENSE'])
  assert.ok(packages.length > 20, `found ${packages.length}`)
})

for (const manifest of packages) {
  test(`${manifest.name} lists the legal files and the release fields`, () => {
    for (const file of LEGAL_FILES) assert.ok(manifest.files.includes(file), `"files" has ${file}`)
    assert.equal(manifest.license, 'MIT')
    assert.equal(manifest.publishConfig?.access, 'public')
    assert.equal(manifest.repository?.url, 'git+https://github.com/ember-workbench/foreman.git')
  })
}

/** A throwaway repo: a root LICENSE, and the packages of `manifests` under packages/. */
function fakeRepo(manifests) {
  const root = mkdtempSync(join(tmpdir(), 'foreman-legal-'))
  writeFileSync(join(root, 'LICENSE'), 'root licence')
  for (const [dir, manifest] of Object.entries(manifests)) {
    mkdirSync(join(root, 'packages', dir), { recursive: true })
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(manifest))
  }
  mkdirSync(join(root, 'packages', 'stray'))
  return root
}

test('copyLegalFiles copies the root LICENSE into each public package', () => {
  const root = fakeRepo({
    core: { name: '@foreman-ts/core' },
    demo: { name: 'demo', private: true },
  })
  try {
    assert.deepEqual(copyLegalFiles(root), [join('packages', 'core', 'LICENSE')])
    assert.equal(readFileSync(join(root, 'packages', 'core', 'LICENSE'), 'utf8'), 'root licence')
    assert.equal(existsSync(join(root, 'packages', 'demo', 'LICENSE')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('copyLegalFiles keeps a LICENSE that the package has of its own', () => {
  const root = fakeRepo({ core: { name: '@foreman-ts/core' } })
  try {
    writeFileSync(join(root, 'packages', 'core', 'LICENSE'), 'own')
    assert.deepEqual(copyLegalFiles(root), [])
    assert.equal(readFileSync(join(root, 'packages', 'core', 'LICENSE'), 'utf8'), 'own')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the release kit checks each tarball for the legal files', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
  assert.deepEqual(workflow.match(/legal-files: (.+)/)[1].split(' '), LEGAL_FILES)
})

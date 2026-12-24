// The registry of this repo: copy.config.json gives each Ember component of Foreman, the style
// sheet of the chat and the inspector, and a copy of each one has every file that it imports.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRegistry } from '../lib/build-registry.mjs'
import { run } from '../lib/copy.mjs'

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = mkdtempSync(join(tmpdir(), 'foreman-registry-'))
const manifest = buildRegistry({ configFile: join(pkg, 'copy.config.json'), outDir })

const CHAT = [
  'chat',
  'thread',
  'turn',
  'composer',
  'turn-bar',
  'agent-picker',
  'skills-panel',
  'tool-call',
  'approval',
  'presence',
  'markdown',
]
const OTHERS = ['voice-button', 'speech-indicator', 'livery', 'launcher', 'inspector', 'styles']

test('the registry has the components of @foreman-ts/ember, the styles and the inspector', () => {
  assert.deepEqual(Object.keys(manifest.items).sort(), [...CHAT, ...OTHERS].sort())
  assert.equal(manifest.command, 'foreman')
  assert.equal(manifest.config, 'foreman.json')
  assert.equal(manifest.path, 'app/foreman')
  assert.equal(
    manifest.version,
    JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version,
  )
})

test('the registry has no server, provider, store, eval or test code', () => {
  const packages = new Set(Object.values(manifest.items).map(item => item.package))
  assert.deepEqual([...packages].sort(), ['@foreman-ts/ember', '@foreman-ts/inspector'])
  for (const item of Object.values(manifest.items)) {
    for (const file of item.files) {
      assert.doesNotMatch(file, /(?:^|\/)(?:index|dovetail|local-connection)\.ts$/, file)
    }
  }
})

test('each file of each item is in the registry', () => {
  for (const [name, item] of Object.entries(manifest.items)) {
    for (const file of item.files)
      assert.ok(existsSync(join(outDir, 'files', file)), `${name}: ${file}`)
    for (const other of item.registryDependencies)
      assert.ok(manifest.items[other], `${name}: ${other}`)
    for (const dependency of item.dependencies) {
      assert.ok(manifest.dependencies[dependency], `${name}: ${dependency}`)
    }
  }
})

test('the chat uses its parts, and the session comes with them', () => {
  assert.deepEqual(manifest.items.chat.registryDependencies, [
    'agent-picker',
    'composer',
    'presence',
    'skills-panel',
    'thread',
    'turn-bar',
  ])
  assert.ok(manifest.items.chat.files.includes('chat/session.ts'))
  assert.deepEqual(manifest.items.styles.files, ['chat/chat.css'])
})

test('the inspector is one item in its own folder, and installs @foreman-ts/ember', () => {
  const { inspector } = manifest.items
  assert.ok(inspector.files.every(file => file.startsWith('inspector/')))
  assert.ok(inspector.files.includes('inspector/inspector.css'))
  assert.ok(inspector.dependencies.includes('@foreman-ts/ember'))
  assert.equal(manifest.dependencies['@foreman-ts/ember'], `^${manifest.version}`)
})

test('add chat copies the chat and its parts into app/foreman', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'foreman-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  const installs = []
  const out = []
  const code = await run(['add', 'chat'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: text => out.push(text),
    stderr: () => {},
    install: (pm, specs) => installs.push({ pm, specs }),
  })
  assert.equal(code, 0)
  for (const file of ['chat/chat.gts', 'chat/thread.gts', 'chat/turn.gts', 'chat/session.ts']) {
    assert.equal(
      readFileSync(join(cwd, 'app/foreman', file), 'utf8'),
      readFileSync(join(outDir, 'files', file), 'utf8'),
      file,
    )
  }
  assert.ok(existsSync(join(cwd, 'foreman.json')))
  assert.equal(installs[0].pm, 'npm')
  assert.ok(installs[0].specs.some(spec => spec.startsWith('@ember-joinery/ember@')))
  assert.ok(installs[0].specs.includes(`@foreman-ts/protocol@^${manifest.version}`))
  assert.match(out.join(''), /npx @foreman-ts\/cli add styles/)
})

test('add livery shows no note of the chat CSS or of Joinery, because the livery uses neither', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'foreman-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  const out = []
  const code = await run(['add', 'livery'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: text => out.push(text),
    stderr: () => {},
    install: () => {},
  })
  assert.equal(code, 0)
  assert.doesNotMatch(out.join(''), /chat\.css/)
  assert.doesNotMatch(out.join(''), /Joinery/)
})

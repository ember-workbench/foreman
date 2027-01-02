import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { STEPS, stepsFrom } from './gate.mjs'

// The commands that CI may run before the gate: they only install (docs/gate.md).
const INSTALLS = [
  'bundle install --gemfile ruby/foreman-harness/Gemfile',
  'bundle install --gemfile ruby/foreman-rails/Gemfile',
  "python -m pip install -e 'python/foreman-fastapi[test]'",
]

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('the gate runs the ten steps of docs/gate.md, in order', () => {
  assert.deepEqual(
    STEPS.map(([name]) => name),
    [
      'format',
      'build',
      'lint',
      'typecheck',
      'unit',
      'ember',
      'guide',
      'ruby',
      'python',
      'conformance',
    ],
  )
})

test('each step is a script of the root package.json', () => {
  const scripts = JSON.parse(read('../package.json')).scripts
  for (const [, command] of STEPS) assert.ok(scripts[command.replace('pnpm ', '')], command)
})

test('docs/gate.md lists each step with its command', () => {
  const doc = read('../docs/gate.md')
  for (const [name, command] of STEPS) {
    assert.match(doc, new RegExp(`\\| \`${name}\`\\s+\\| \`${command}\``), name)
  }
})

test('docs/gate.md lists each opt-in live script, and the gate runs none of them', () => {
  const scripts = JSON.parse(read('../package.json')).scripts
  const live = Object.keys(scripts).filter(name => name.startsWith('test:live:'))
  assert.ok(live.length > 0, 'no test:live:* script')
  const doc = read('../docs/gate.md')
  for (const name of live) assert.ok(doc.includes(`pnpm ${name}`), name)
  for (const [, command] of STEPS) assert.ok(!command.includes('test:live:'), command)
})

test('the gate job runs the gate and no other check', () => {
  const ci = read('../.github/workflows/ci.yml').split('\n  health:')[0]
  const runs = [...ci.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map(match => match[1])
  assert.equal(runs.at(-1), 'pnpm gate')
  assert.deepEqual(
    runs.filter(run => /^pnpm (?!install|gate$)/.test(run)),
    [],
    'CI runs a pnpm check that the gate does not run',
  )
  assert.deepEqual(
    runs.filter(run => !/^pnpm (install|gate)/.test(run) && !INSTALLS.includes(run)),
    [],
    'CI runs a command that is not the install or the gate',
  )
})

test('stepsFrom starts at a step, and refuses a step that does not exist', () => {
  assert.deepEqual(
    stepsFrom('python').map(([name]) => name),
    ['python', 'conformance'],
  )
  assert.deepEqual(stepsFrom(undefined), STEPS)
  assert.throws(() => stepsFrom('nope'), /no step nope/)
})

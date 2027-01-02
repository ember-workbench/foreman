import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const ROOT = join(import.meta.dirname, '..')
const SETUP = join(ROOT, 'scripts/setup-foreman.sh')
const SHIP = join(ROOT, 'scripts/ship-foreman.sh')

/** The names of the packages that go to npm: each package that is not private. */
function publicPackages() {
  return readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry =>
      JSON.parse(readFileSync(join(ROOT, 'packages', entry.name, 'package.json'), 'utf8')),
    )
    .filter(pkg => pkg.private !== true)
    .map(pkg => pkg.name)
    .sort()
}

/**
 * Runs a script with `--dry-run`. A dry run prints the commands and runs none of them. The ship
 * script releases this checkout (FOREMAN_DIR), because CI has no ~/dev/foreman.
 */
function dryRun(script) {
  return execFileSync('bash', [script, '--dry-run'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, FOREMAN_DIR: ROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

for (const script of [SETUP, SHIP]) {
  test(`${script.replace(`${ROOT}/`, '')} is an executable bash script with strict mode`, () => {
    accessSync(script, constants.X_OK)
    const text = readFileSync(script, 'utf8')
    assert.match(text, /^#!\/usr\/bin\/env bash\n/)
    assert.match(text, /\nset -euo pipefail\n/)
    execFileSync('bash', ['-n', script])
  })
}

test('the setup script sets trust and claims each public package with the release kit', () => {
  const out = dryRun(SETUP)
  const names = publicPackages()
  assert.ok(names.length > 20, 'Foreman has more than 20 public packages')
  const trust = out.indexOf('+ node ../release-kit/tools/trust.mjs --yes')
  assert.ok(trust >= 0, 'the setup script runs trust.mjs')
  for (const name of names) {
    assert.ok(name.startsWith('@foreman-ts/'), `${name} is in the foreman-ts scope`)
    assert.ok(
      out.indexOf(`+ node ../release-kit/tools/claim.mjs ${name} --yes`) > trust,
      `the setup script claims ${name} after trust.mjs`,
    )
  }
  assert.ok(out.includes('npm org ls foreman-ts'), 'the setup script checks the npm org')
  assert.match(out, /GitHub Actions/, 'the setup script gives the Pages source')
})

test('a trust that fails does not stop the setup script (E409: the package is trusted)', () => {
  const text = readFileSync(SETUP, 'utf8')
  assert.match(text, /trust\.mjs --yes \|\|/)
})

test('the ship script releases the branch and then the site, and changes nothing in a dry run', () => {
  const out = dryRun(SHIP)
  const release = out.indexOf(
    'bash ~/.claude/skills/oss-release/release.sh --merge feat/joe/foreman-v1',
  )
  const site = out.indexOf(
    'bash ~/.claude/skills/release-workbench/release-workbench.sh --no-release',
  )
  assert.ok(release >= 0, 'the ship script runs the release of feat/joe/foreman-v1')
  assert.ok(site > release, 'the ship script updates the site after the release')
  assert.ok(out.includes('joegaudet/joegaudet.github.io'), 'the ship script merges the site PR')
  assert.ok(out.includes('ember-workbench/jig'), 'the ship script merges the Jig PR')
})

test('the ship script marks the draft PRs ready before it merges them, as joegaudet', () => {
  const out = dryRun(SHIP)
  for (const repo of ['joegaudet/joegaudet.github.io', 'ember-workbench/jig']) {
    const ready = out.indexOf(`gh pr ready feat/joe/foreman --repo ${repo}`)
    const merge = out.indexOf(`gh pr merge feat/joe/foreman --repo ${repo}`)
    assert.ok(ready >= 0 && merge > ready, repo)
  }
  assert.match(readFileSync(SHIP, 'utf8'), /gh auth token --user joegaudet/)
})

test('the ship script runs the release check first, and a dry run only warns', () => {
  const out = dryRun(SHIP)
  const check = out.indexOf(`node ${ROOT}/scripts/release-check.mjs ${ROOT}`)
  const release = out.indexOf('oss-release/release.sh')
  assert.ok(check >= 0 && check < release, 'the check comes before the release')
})

test('a real run of the ship script stops before the release while a package needs .vendor/', () => {
  // A throwaway repo that needs the vendor link, and a throwaway HOME: if the check let the run
  // through, the commands would find no release.sh and no gh login.
  const repo = mkdtempSync(join(tmpdir(), 'ship-foreman-'))
  const home = mkdtempSync(join(tmpdir(), 'ship-foreman-home-'))
  try {
    mkdirSync(join(repo, 'scripts'))
    mkdirSync(join(repo, 'packages', 'server'), { recursive: true })
    writeFileSync(
      join(repo, 'scripts', 'release-check.mjs'),
      readFileSync(join(ROOT, 'scripts/release-check.mjs')),
    )
    writeFileSync(
      join(repo, 'vendor-link.json'),
      JSON.stringify({ sources: { dovetail: { packages: ['@dovetail-ts/server'] } } }),
    )
    writeFileSync(
      join(repo, 'packages', 'server', 'package.json'),
      JSON.stringify({ name: '@foreman-ts/server', dependencies: { '@dovetail-ts/server': '^1' } }),
    )
    const run = spawnSync('bash', [SHIP], {
      encoding: 'utf8',
      env: { ...process.env, FOREMAN_DIR: repo, HOME: home },
    })
    const output = run.stdout + run.stderr
    assert.notEqual(run.status, 0)
    assert.match(output, /ship-dovetail\.sh/)
    assert.doesNotMatch(output, /oss-release\/release\.sh/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('a real run of the ship script merges only the Workbench PRs that are still open', () => {
  // joegaudet.github.io#31 merged before the first release. `gh pr ready` and `gh pr merge` on a
  // merged PR fail, and the script would stop after the release. A throwaway repo with no vendor
  // link, a throwaway HOME with stub skills, and a fake gh on PATH that logs each call.
  const repo = mkdtempSync(join(tmpdir(), 'ship-foreman-'))
  const home = mkdtempSync(join(tmpdir(), 'ship-foreman-home-'))
  const bin = mkdtempSync(join(tmpdir(), 'ship-foreman-bin-'))
  const log = join(bin, 'gh.log')
  try {
    mkdirSync(join(repo, 'scripts'))
    writeFileSync(
      join(repo, 'scripts', 'release-check.mjs'),
      readFileSync(join(ROOT, 'scripts/release-check.mjs')),
    )
    for (const skill of ['oss-release/release.sh', 'release-workbench/release-workbench.sh']) {
      mkdirSync(join(home, '.claude/skills', skill, '..'), { recursive: true })
      writeFileSync(join(home, '.claude/skills', skill), `echo "stub ${skill} $*"\n`)
    }
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/usr/bin/env bash',
        `echo "$*" >> ${log}`,
        'case "$*" in',
        '  "auth token --user joegaudet") echo fake ;;',
        '  "pr view feat/joe/foreman --repo joegaudet/joegaudet.github.io"*) echo MERGED ;;',
        '  "pr view feat/joe/foreman --repo ember-workbench/jig"*) echo OPEN ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    )
    const run = spawnSync('bash', [SHIP], {
      encoding: 'utf8',
      env: { ...process.env, FOREMAN_DIR: repo, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    })
    const output = run.stdout + run.stderr
    assert.equal(run.status, 0, output)
    const calls = readFileSync(log, 'utf8')
    assert.doesNotMatch(
      calls,
      /pr (ready|merge) feat\/joe\/foreman --repo joegaudet\/joegaudet\.github\.io/,
    )
    assert.match(calls, /pr ready feat\/joe\/foreman --repo ember-workbench\/jig/)
    assert.match(
      calls,
      /pr merge feat\/joe\/foreman --repo ember-workbench\/jig --squash --delete-branch/,
    )
    assert.match(output, /stub release-workbench\/release-workbench\.sh --no-release/)
  } finally {
    for (const dir of [repo, home, bin]) rmSync(dir, { recursive: true, force: true })
  }
})

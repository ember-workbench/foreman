// The tests of the copy engine (lib/build-registry.mjs and lib/copy.mjs). They make a small repo
// in a temporary folder, so they do not depend on the packages of this repo.
//
// This file is the same in each Ember Workbench library. Change the copy in each repo together.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildRegistry, globPattern, imports, itemName } from '../lib/build-registry.mjs'
import { installCommand, run, unifiedDiff } from '../lib/copy.mjs'

/** Writes each file of `tree` (path → text, or an object for JSON) under a new folder. */
function folder(tree) {
  const root = mkdtempSync(join(tmpdir(), 'copy-engine-'))
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof text === 'string' ? text : JSON.stringify(text))
  }
  return root
}

/** A repo with two packages: a component package and a core package that it uses. */
const REPO = {
  'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - test-app\n",
  'packages/core/package.json': { name: '@kit/core', version: '2.3.0' },
  'packages/core/src/index.ts': "export { slug } from './slug.js'\n",
  'packages/core/src/slug.ts':
    "import is from '@sindresorhus/is'\nexport const slug = (s: string) => s\n",
  'packages/ember/package.json': {
    name: '@kit/ember',
    version: '1.4.0',
    dependencies: { '@kit/core': 'workspace:*', lucide: '^0.474.0' },
    peerDependencies: { 'ember-source': '>=6.8.0', '@glimmer/component': '^2.0.0' },
  },
  'packages/ember/src/components/button.gts':
    "import Component from '@glimmer/component'\nimport { on } from '@ember/modifier'\nimport Icon from './icon.gts'\nimport { cx } from '../-private/cx'\nimport './button.css'\n// it's a button: import x from 'not-a-real-import'\nexport default class Button extends Component {}\n",
  'packages/ember/src/components/button.css': '.button {}\n',
  'packages/ember/src/components/icon.gts':
    "import { createElement } from 'lucide'\nexport default <template>icon</template>\n",
  'packages/ember/src/components/card/index.gts':
    "import Button from '../button.gts'\nimport { slug } from '@kit/core'\nexport default <template>card</template>\n",
  'packages/ember/src/components/button.test.gts': "import 'missing-on-purpose'\n",
  'packages/ember/src/-private/cx.ts': "export const cx = (...a: string[]) => a.join(' ')\n",
  'test-app/package.json': { name: 'test-app', version: '0.0.0', private: true },
}

const CONFIG = {
  command: 'kit',
  config: 'kit.json',
  path: 'app/kit',
  noun: 'component',
  sources: [{ package: 'packages/ember', include: ['components/**/*.gts'] }],
  notes: [{ unless: '@ember-joinery/ember', text: 'Import the CSS of Joinery.' }],
}

/** Builds the registry of a repo into a new folder. */
function registry(tree = REPO, config = CONFIG) {
  const root = folder(tree)
  const outDir = mkdtempSync(join(tmpdir(), 'copy-registry-'))
  const manifest = buildRegistry({ config, root, outDir, version: '1.4.0' })
  return { root, outDir, manifest }
}

/** A throwaway app: a package.json with these dependencies, and a pnpm lockfile. */
function app(dependencies = {}) {
  return folder({ 'package.json': { name: 'my-app', dependencies }, 'pnpm-lock.yaml': '' })
}

/** Runs the CLI in `cwd`, collecting what it prints and what it installs. */
async function cli(registryDir, cwd, args, { isTTY = false, answer = false } = {}) {
  const out = []
  const installs = []
  const questions = []
  const code = await run(args, {
    cwd,
    registryDir,
    isTTY,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    confirm: async question => (questions.push(question), answer),
    install: (pm, specs, dir) => installs.push({ pm, specs, dir }),
  })
  return { code, output: out.join(''), installs, questions }
}

const sha = text => createHash('sha256').update(text).digest('hex')

test('imports finds static, side-effect, re-export and dynamic imports, and skips comments', () => {
  const source = [
    "import a from './a'",
    "import { b,\n  c } from '../b.ts'",
    "import './side.css'",
    "export * from './d.js'",
    'export { e } from "e-pkg"',
    "const f = await import('./f.ts')",
    "// import g from './g'",
    '/* import h from "./h" */',
  ].join('\n')
  assert.deepEqual(imports(source), ['./a', '../b.ts', './side.css', './d.js', 'e-pkg', './f.ts'])
})

test('globPattern matches ** across folders and * in one name', () => {
  assert.ok(globPattern('components/**/*.gts').test('components/button.gts'))
  assert.ok(globPattern('components/**/*.gts').test('components/a/b/card.gts'))
  assert.ok(!globPattern('components/*.gts').test('components/a/card.gts'))
  assert.ok(globPattern('*.{ts,gts}').test('form.gts'))
  assert.ok(!globPattern('*.{ts,gts}').test('form.js'))
})

test('itemName is the file name, or the folder name of an index file', () => {
  assert.equal(itemName('components/button.gts'), 'button')
  assert.equal(itemName('connectors/notion/index.ts'), 'notion')
  assert.equal(itemName('index.ts'), 'index')
})

test('the registry follows relative imports and records items, packages and versions', () => {
  const { manifest, outDir } = registry()
  assert.deepEqual(Object.keys(manifest.items), ['button', 'card', 'icon'])
  assert.deepEqual(manifest.items.button, {
    package: '@kit/ember',
    files: ['components/button.gts', '-private/cx.ts', 'components/button.css'],
    registryDependencies: ['icon'],
    dependencies: [],
  })
  assert.deepEqual(manifest.items.card.registryDependencies, ['button'])
  // A package of the repo gets ^ its version, not workspace:*.
  assert.deepEqual(manifest.dependencies, { '@kit/core': '^2.3.0', lucide: '^0.474.0' })
  assert.deepEqual(manifest.workspace, ['@kit/core', '@kit/ember', 'test-app'])
  assert.equal(manifest.command, 'kit')
  assert.equal(manifest.version, '1.4.0')
  assert.equal(
    readFileSync(join(outDir, 'files/components/card/index.gts'), 'utf8'),
    REPO['packages/ember/src/components/card/index.gts'],
  )
  // A test file is not an item, and it is not copied.
  assert.ok(!existsSync(join(outDir, 'files/components/button.test.gts')))
})

test('a file with a test name is copied when a source file imports it', () => {
  const tree = {
    ...REPO,
    'packages/ember/src/components/query.gts':
      "import { pushSubscriptionTest } from './push-subscription-test.js'\nexport default <template>{{pushSubscriptionTest}}</template>\n",
    'packages/ember/src/components/push-subscription-test.ts':
      "export const pushSubscriptionTest = 'subscription { test }'\n",
  }
  const { manifest, outDir } = registry(tree)
  // It is not an item, because the include glob never makes a test file an item.
  assert.deepEqual(Object.keys(manifest.items), ['button', 'card', 'icon', 'query'])
  assert.deepEqual(manifest.items.query.files, [
    'components/query.gts',
    'components/push-subscription-test.ts',
  ])
  assert.ok(existsSync(join(outDir, 'files/components/push-subscription-test.ts')))
  assert.ok(!existsSync(join(outDir, 'files/components/button.test.gts')))
})

test('the registry maps a .js import to the .ts file and finds an index file', () => {
  const { manifest } = registry(REPO, {
    ...CONFIG,
    sources: [{ package: 'packages/core', items: { core: 'index.ts' } }],
    ignore: ['@sindresorhus/is'],
  })
  assert.deepEqual(manifest.items.core.files, ['index.ts', 'slug.ts'])
})

test('with two sources, each copy goes in the folder of its package', () => {
  const { manifest } = registry(
    {
      ...REPO,
      'packages/core/package.json': {
        name: '@kit/core',
        version: '2.3.0',
        dependencies: { '@sindresorhus/is': '^7.0.0' },
      },
    },
    {
      ...CONFIG,
      sources: [
        { package: 'packages/ember', include: ['components/*.gts'] },
        { package: 'packages/core', items: { slug: 'slug.ts' } },
      ],
    },
  )
  assert.deepEqual(manifest.items.slug.files, ['core/slug.ts'])
  assert.deepEqual(manifest.items.icon.files, ['ember/components/icon.gts'])
  assert.deepEqual(manifest.items.slug.dependencies, ['@sindresorhus/is'])
})

test('the registry stops on an import that it cannot copy or install', () => {
  const broken =
    (path, text, config = CONFIG) =>
    () =>
      registry({ ...REPO, [path]: text }, config)
  assert.throws(
    broken('packages/ember/src/components/icon.gts', "import x from './nowhere'\n"),
    /imports "\.\/nowhere", and no file has that name/,
  )
  assert.throws(
    broken('packages/ember/src/components/icon.gts', "import x from 'left-pad'\n"),
    /imports "left-pad", which is not a dependency or a peer dependency of @kit\/ember/,
  )
  assert.throws(
    broken('packages/ember/src/components/icon.gts', "import x from '../../package.json'\n"),
    /outside src\//,
  )
  assert.throws(
    broken('packages/ember/src/components/icon.gts', "import x from '#private'\n"),
    /cannot use the "imports" field/,
  )
  assert.throws(
    broken('packages/ember/src/components/x/button.gts', 'export default 1\n'),
    /Two items have the name "button"/,
  )
  assert.throws(
    () =>
      registry(REPO, {
        ...CONFIG,
        sources: [{ package: 'packages/ember', include: ['nothing/*.gts'] }],
      }),
    /gives no items/,
  )
})

test('add copies the item, the items it imports and their files, and records the hashes', async () => {
  const { outDir } = registry()
  const cwd = app()
  const { code, output } = await cli(outDir, cwd, ['add', 'card'])
  assert.equal(code, 0)
  for (const file of [
    'components/card/index.gts',
    'components/button.gts',
    'components/icon.gts',
    '-private/cx.ts',
    'components/button.css',
  ]) {
    assert.equal(
      readFileSync(join(cwd, 'app/kit', file), 'utf8'),
      readFileSync(join(outDir, 'files', file), 'utf8'),
      file,
    )
  }
  const record = JSON.parse(readFileSync(join(cwd, 'kit.json'), 'utf8'))
  assert.equal(record.path, 'app/kit')
  assert.equal(
    record.files['components/icon.gts'],
    sha(REPO['packages/ember/src/components/icon.gts']),
  )
  assert.match(output, /Created app\/kit\/components\/card\/index\.gts/)
  assert.match(output, /Import the CSS of Joinery\./)
  assert.match(output, /The copies are TypeScript/)
})

test('add installs the missing packages with the package manager of the lockfile', async () => {
  const { outDir } = registry()
  const cwd = app({ lucide: '^0.400.0' })
  const { installs } = await cli(outDir, cwd, ['add', 'card'])
  assert.deepEqual(installs, [{ pm: 'pnpm', specs: ['@kit/core@^2.3.0'], dir: cwd }])
})

test('add updates a package of the repo when the app has an older range, and no other package', async () => {
  const { outDir } = registry()
  const cwd = app({ '@kit/core': '^2.0.0', lucide: '^0.100.0' })
  const { installs } = await cli(outDir, cwd, ['add', 'card'])
  assert.deepEqual(installs[0].specs, ['@kit/core@^2.3.0'])
  const current = app({ '@kit/core': '^2.3.0', lucide: '^0.100.0' })
  assert.deepEqual((await cli(outDir, current, ['add', 'card'])).installs, [])
})

test('a second add changes nothing, and an untouched old copy is updated', async () => {
  const { outDir } = registry()
  const cwd = app({ lucide: '^0.474.0', typescript: '^5.0.0', '@ember-joinery/ember': '^2.0.0' })
  await cli(outDir, cwd, ['add', 'icon'])
  const again = await cli(outDir, cwd, ['add', 'icon'])
  assert.equal(again.output, 'Everything is up to date.\n')

  // An earlier version wrote the copy and the record: the copy is not edited, so add updates it.
  const old = 'export default <template>old icon</template>\n'
  writeFileSync(join(cwd, 'app/kit/components/icon.gts'), old)
  writeFileSync(
    join(cwd, 'kit.json'),
    JSON.stringify({ path: 'app/kit', files: { 'components/icon.gts': sha(old) } }),
  )
  const update = await cli(outDir, cwd, ['add', 'icon'])
  assert.match(update.output, /Updated app\/kit\/components\/icon\.gts/)
})

test('add keeps an edited copy unless the user says yes or passes --overwrite', async () => {
  const { outDir } = registry()
  const cwd = app({ lucide: '^0.474.0' })
  await cli(outDir, cwd, ['add', 'icon'])
  const target = join(cwd, 'app/kit/components/icon.gts')
  writeFileSync(target, 'mine\n')

  const kept = await cli(outDir, cwd, ['add', 'icon'], { isTTY: true, answer: false })
  assert.deepEqual(kept.questions, [
    'app/kit/components/icon.gts already exists and differs. Overwrite it?',
  ])
  assert.equal(readFileSync(target, 'utf8'), 'mine\n')
  assert.match(kept.output, /Skipped 1 changed file/)

  const yes = await cli(outDir, cwd, ['add', 'icon', '--yes'], { isTTY: true, answer: true })
  assert.deepEqual(yes.questions, [], '--yes does not ask, and keeps the file')
  assert.equal(readFileSync(target, 'utf8'), 'mine\n')

  await cli(outDir, cwd, ['add', 'icon'], { isTTY: true, answer: true })
  assert.equal(readFileSync(target, 'utf8'), REPO['packages/ember/src/components/icon.gts'])

  writeFileSync(target, 'mine again\n')
  await cli(outDir, cwd, ['add', 'icon', '--overwrite'])
  assert.equal(readFileSync(target, 'utf8'), REPO['packages/ember/src/components/icon.gts'])
})

test('--dry-run, --diff and --view write nothing', async () => {
  const { outDir } = registry()
  const cwd = app()
  const dry = await cli(outDir, cwd, ['add', 'button', '--dry-run'])
  assert.match(dry.output, /kit 1\.4\.0: add button, icon/)
  assert.match(dry.output, /create\s+app\/kit\/components\/button\.gts/)
  assert.match(dry.output, /create\s+kit\.json/)
  assert.match(dry.output, /Would install: lucide@\^0\.474\.0/)

  const view = await cli(outDir, cwd, ['add', 'icon', '--view', 'icon.gts'])
  assert.equal(
    view.output,
    `// app/kit/components/icon.gts\n${REPO['packages/ember/src/components/icon.gts']}\n`,
  )

  const diff = await cli(outDir, cwd, ['add', 'icon', '--diff'])
  assert.match(
    diff.output,
    /^--- app\/kit\/components\/icon\.gts \(yours\)\n\+\+\+ app\/kit\/components\/icon\.gts \(1\.4\.0\)\n@@ -0,0 \+1,2 @@/,
  )
  assert.ok(!existsSync(join(cwd, 'app/kit')))
  assert.ok(!existsSync(join(cwd, 'kit.json')))

  const unknown = await cli(outDir, cwd, ['add', 'icon', '--diff', 'nope.gts'])
  assert.equal(unknown.code, 1)
})

test('--diff without a path shows the first five changed files and counts the others', async () => {
  const tree = { ...REPO }
  for (let n = 1; n <= 7; n++)
    tree[`packages/ember/src/components/item${n}.gts`] = `export const n = ${n}\n`
  const { outDir } = registry(tree)
  const cwd = app()
  const diff = await cli(outDir, cwd, ['add', '--all', '--diff'])
  assert.equal(diff.code, 0)
  assert.equal(diff.output.match(/^--- /gm).length, 5)
  assert.match(diff.output, /… and \d+ more changed files\. Name one: --diff <file>\./)
})

test('--path sets the folder, and the record keeps it', async () => {
  const { outDir } = registry()
  const cwd = app()
  await cli(outDir, cwd, ['add', 'icon', '--path', 'app/ui'])
  assert.ok(existsSync(join(cwd, 'app/ui/components/icon.gts')))
  const moved = await cli(outDir, cwd, ['add', 'icon', '--path', 'app/other'])
  assert.equal(moved.code, 1)
  assert.match(moved.output, /kit\.json keeps the copies in app\/ui/)
  const outside = await cli(outDir, app(), ['add', 'icon', '--path', '../x'])
  assert.equal(outside.code, 1)
})

test('list, --version, help and the errors', async () => {
  const { outDir } = registry()
  const cwd = app()
  assert.equal((await cli(outDir, cwd, ['list'])).output, 'button\ncard\nicon\n')
  assert.equal((await cli(outDir, cwd, ['--version'])).output, '1.4.0\n')
  assert.match(
    (await cli(outDir, cwd, ['--help'])).output,
    /^Usage: kit add \[components\.\.\.\] \[options\]/,
  )
  assert.equal((await cli(outDir, cwd, [])).code, 1)
  const typo = await cli(outDir, cwd, ['add', 'buton'])
  assert.equal(typo.code, 1)
  assert.match(typo.output, /Unknown component "buton"\. Did you mean: button\?/)
  assert.match((await cli(outDir, cwd, ['add'])).output, /Name a component to add, or pass --all/)
  assert.match((await cli(outDir, cwd, ['remove', 'x'])).output, /Unknown command "remove"/)
  assert.match((await cli(outDir, cwd, ['add', '--nope'])).output, /Unknown option --nope/)
  await assert.rejects(
    run(['list'], { registryDir: join(cwd, 'nowhere') }),
    /The registry is not built/,
  )
})

test('a note with items shows only when add copies one of those items', async () => {
  const config = {
    ...CONFIG,
    notes: [
      { items: ['button'], text: 'Register the button.' },
      { items: ['card'], unless: '@kit/ember', text: 'Register the card.' },
    ],
  }
  const { outDir } = registry(REPO, config)
  // The icon alone: neither note.
  const icon = await cli(outDir, app(), ['add', 'icon'])
  assert.doesNotMatch(icon.output, /Register the/)
  // The card copies the button too, so both notes show.
  const card = await cli(outDir, app(), ['add', 'card'])
  assert.match(card.output, /Register the button\./)
  assert.match(card.output, /Register the card\./)
  // `unless` still applies.
  const withPackage = await cli(outDir, app({ '@kit/ember': '^1.0.0' }), ['add', 'card'])
  assert.doesNotMatch(withPackage.output, /Register the card\./)
})

test('a note that names an unknown item stops the build', () => {
  assert.throws(
    () => registry(REPO, { ...CONFIG, notes: [{ items: ['buton'], text: 'x' }] }),
    /note names the item "buton", which the registry does not have/,
  )
})

test('an item that imports an untyped package gets the .d.ts file that declares it', async () => {
  const tree = {
    ...REPO,
    'packages/ember/package.json': {
      ...REPO['packages/ember/package.json'],
      dependencies: {
        ...REPO['packages/ember/package.json'].dependencies,
        'js-quantities': '^1.8.0',
      },
    },
    'packages/ember/src/components/amount.gts':
      "import Qty from 'js-quantities'\nexport default <template>{{Qty}}</template>\n",
    'packages/ember/src/types/js-quantities.d.ts':
      "declare module 'js-quantities' {\n  export default function Qty(value: string): unknown\n}\n",
    'packages/ember/src/types/css.d.ts': "declare module '*.css'\n",
  }
  const { manifest, outDir } = registry(tree)
  assert.deepEqual(manifest.items.amount.files, [
    'components/amount.gts',
    'types/js-quantities.d.ts',
  ])
  assert.deepEqual(manifest.items.amount.dependencies, ['js-quantities'])
  // An item that does not import it does not get it, and a pattern declaration is never copied.
  assert.ok(!manifest.items.button.files.some(file => file.endsWith('.d.ts')))
  assert.ok(existsSync(join(outDir, 'files/types/js-quantities.d.ts')))
  assert.ok(!existsSync(join(outDir, 'files/types/css.d.ts')))
  const cwd = app()
  await cli(outDir, cwd, ['add', 'amount'])
  assert.ok(existsSync(join(cwd, 'app/kit/types/js-quantities.d.ts')))
})

test('the TypeScript note names the Babel plugin only as a step for Ember', async () => {
  const { outDir } = registry()
  const { output } = await cli(outDir, app(), ['add', 'icon'])
  assert.match(output, /The copies are TypeScript\. Your app needs TypeScript to build them\./)
  assert.match(output, /An Ember app also needs @babel\/plugin-transform-typescript/)
})

test('add --all copies every item', async () => {
  const { outDir } = registry()
  const cwd = app()
  await cli(outDir, cwd, ['add', '--all'])
  const record = JSON.parse(readFileSync(join(cwd, 'kit.json'), 'utf8'))
  assert.equal(Object.keys(record.files).length, 5)
})

test('installCommand quotes ranges on Windows', () => {
  assert.deepEqual(installCommand('npm', ['a@^1.0.0'], 'linux'), {
    command: 'npm',
    args: ['install', 'a@^1.0.0'],
    shell: false,
  })
  assert.deepEqual(installCommand('pnpm', ['a@^1.0.0'], 'win32'), {
    command: 'pnpm',
    args: ['add', '"a@^1.0.0"'],
    shell: true,
  })
})

test('unifiedDiff gives no diff for the same text, and a hunk for a change', () => {
  assert.equal(unifiedDiff('f', 'a\nb\n', 'a\r\nb'), '')
  assert.equal(
    unifiedDiff('f', 'a\nb\n', 'a\nc\n', '2.0.0'),
    '--- f (yours)\n+++ f (2.0.0)\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
  )
})

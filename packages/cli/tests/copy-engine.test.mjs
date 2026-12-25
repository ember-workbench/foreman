// The tests of the copy engine (lib/build-registry.mjs and lib/copy.mjs). They make a small repo
// in a temporary folder, so they do not depend on the packages of this repo.
//
// This file is the same in each Ember Workbench library. Change the copy in each repo together.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import {
  buildRegistry,
  cssImports,
  globPattern,
  imports,
  itemName,
} from '../lib/build-registry.mjs'
import { installCommand, run, unifiedDiff } from '../lib/copy.mjs'

/** Each folder that a test makes is in this one, which goes away after the last test. */
const TEMPORARY = mkdtempSync(join(tmpdir(), 'copy-engine-'))
after(() => rmSync(TEMPORARY, { recursive: true, force: true }))

/** Writes each file of `tree` (path → text, or an object for JSON) under a new folder. */
function folder(tree) {
  const root = mkdtempSync(join(TEMPORARY, 'repo-'))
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
  const outDir = mkdtempSync(join(TEMPORARY, 'registry-'))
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

/** The rest of a result of `cli` that installs nothing and asks nothing. */
const NOTHING = { installs: [], questions: [] }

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

test('cssImports finds each @import of a style sheet, and skips comments and URLs', () => {
  const source = [
    "@import '@fontsource-variable/inter/wght.css';",
    '@import "./tokens.css" layer(base);',
    "@import url('../theme.css');",
    '@import url(fonts/mono.css) screen;',
    "@import 'https://fonts.example/a.css';",
    "@import url('//cdn.example/b.css');",
    "/* @import 'commented.css'; */",
    '.a { content: "@import \'no\'"; }',
  ].join('\n')
  assert.deepEqual(cssImports(source), [
    '@fontsource-variable/inter/wght.css',
    './tokens.css',
    '../theme.css',
    './fonts/mono.css',
  ])
})

test('the registry installs the package of a bare @import of a style sheet', async () => {
  const root = folder({
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/ember/package.json': {
      name: '@kit/ember',
      version: '1.0.0',
      dependencies: { '@fontsource-variable/inter': '^5.3.2' },
    },
    'packages/ember/src/components/badge.gts': "import '../badge.css'\n",
    'packages/ember/src/badge.css':
      "@import '@fontsource-variable/inter/wght.css';\n@import './badge-colors.css';\n",
    'packages/ember/src/badge-colors.css': '.badge { color: red; }\n',
    'packages/cli/copy.config.json': {
      command: 'kit',
      config: 'kit.json',
      path: 'app/kit',
      noun: 'component',
      sources: [{ package: 'packages/ember', include: ['components/**/*.gts'] }],
    },
    'packages/cli/package.json': { name: '@kit/cli', version: '1.0.0' },
  })
  const outDir = join(root, 'registry')
  const manifest = buildRegistry({
    configFile: join(root, 'packages/cli/copy.config.json'),
    outDir,
  })
  assert.deepEqual(manifest.items.badge, {
    package: '@kit/ember',
    files: ['components/badge.gts', 'badge.css', 'badge-colors.css'],
    registryDependencies: [],
    dependencies: ['@fontsource-variable/inter'],
  })
  assert.equal(manifest.dependencies['@fontsource-variable/inter'], '^5.3.2')
  const cwd = folder({ 'package.json': { name: 'app' } })
  const installs = []
  const code = await run(['add', 'badge'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: () => {},
    stderr: () => {},
    install: (pm, specs) => installs.push({ pm, specs }),
  })
  assert.equal(code, 0)
  assert.ok(installs[0].specs.includes('@fontsource-variable/inter@^5.3.2'))
  assert.ok(existsSync(join(cwd, 'app/kit/badge-colors.css')))
})

test('globPattern matches ** across folders and * in one name', () => {
  assert.ok(globPattern('components/**/*.gts').test('components/button.gts'))
  assert.ok(globPattern('components/**/*.gts').test('components/a/b/card.gts'))
  assert.ok(!globPattern('components/*.gts').test('components/a/card.gts'))
  assert.ok(globPattern('*.{ts,gts}').test('form.gts'))
  assert.ok(!globPattern('*.{ts,gts}').test('form.js'))
})

test('globPattern matches ? and nested braces, and takes each other character as it is', () => {
  assert.ok(globPattern('a?.ts').test('ab.ts'))
  assert.ok(!globPattern('a?.ts').test('a/.ts'))
  assert.ok(globPattern('{a,b{c,d}}.ts').test('bd.ts'))
  assert.ok(!globPattern('{a,b{c,d}}.ts').test('b.ts'))
  assert.ok(globPattern('a,b}.ts').test('a,b}.ts'))
  assert.ok(!globPattern('a,b.ts').test('ab.ts'))
  assert.ok(globPattern('{a}}').test('a}'))
  assert.ok(!globPattern('a.ts').test('axts'))
  assert.ok(globPattern('(a|b)[c]$^+\\').test('(a|b)[c]$^+\\'))
  assert.ok(globPattern('src/**').test('src/a/b.ts'))
  assert.equal(globPattern('***/a').source, '^.*[^/]*\\/a$')
  assert.equal(globPattern('').source, '^$')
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

/** A repo with the source `files` in packages/kit/src, and the fields of its package.json. */
const kit = (files, fields = {}) => ({
  'packages/kit/package.json': { name: '@kit/kit', version: '3.1.0', ...fields },
  ...Object.fromEntries(
    Object.entries(files).map(([file, text]) => [`packages/kit/src/${file}`, text]),
  ),
})
const source = fields => ({ ...CONFIG, sources: [{ package: 'packages/kit', ...fields }] })

test('a source can have a folder, a prefix, excluded files and named items', () => {
  const tree = {
    ...kit({}),
    'packages/kit/lib/a.ts': "import './deep/b.js'\n",
    'packages/kit/lib/deep/b.ts': '',
    'packages/kit/lib/deep/c.spec.ts': '',
    'packages/kit/lib/deep/d-test.css': '',
    'packages/kit/lib/types.d.ts': '',
    'packages/kit/lib/main.ts': '',
  }
  const { manifest } = registry(
    tree,
    source({
      src: 'lib',
      as: 'mine',
      prefix: 'kit-',
      include: ['**/*'],
      exclude: ['main.*', 'a.ts'],
      items: { main: 'main.ts' },
    }),
  )
  assert.deepEqual(
    Object.entries(manifest.items).map(([name, item]) => [name, item.files]),
    [
      ['kit-b', ['mine/deep/b.ts']],
      ['kit-d-test', ['mine/deep/d-test.css']],
      ['main', ['mine/main.ts']],
    ],
  )
})

test('an import resolves as a bundler does it: the file, the source of a .js name, an index', () => {
  const files = {
    'main.ts': [
      "import './exact.css'",
      "import './js-ts.js'",
      "import './js-gts.js'",
      "import './jsx.jsx'",
      "import './mjs.mjs'",
      "import './cjs.cjs'",
      "import './both'",
      "import './bare-gjs'",
      "import './folder'",
      "import './data.json'",
    ].join('\n'),
    'exact.css': '',
    'js-ts.ts': '',
    'js-gts.gts': '',
    'jsx.tsx': '',
    'mjs.mts': '',
    'cjs.cts': '',
    'both.ts': '',
    'both.gts': '',
    'both/index.ts': '',
    'bare-gjs.gjs': '',
    'folder/index.gts': '',
    // Only code and style sheets have imports.
    'data.json': 'import "./nowhere"\n@import "./nowhere";\n',
  }
  const { manifest, outDir } = registry(kit(files), source({ items: { main: 'main.ts' } }))
  assert.deepEqual(manifest.items.main.files, [
    'main.ts',
    'exact.css',
    'js-ts.ts',
    'js-gts.gts',
    'jsx.tsx',
    'mjs.mts',
    'cjs.cts',
    'both.ts',
    'bare-gjs.gjs',
    'folder/index.gts',
    'data.json',
  ])
  assert.ok(!existsSync(join(outDir, 'files/both.gts')))
})

test('two items and two files can import each other', async () => {
  const files = {
    'a.ts': "import './c'\nimport './b'\nimport './a'\nimport './shared'\n",
    'b.ts': "import './a'\nimport './shared'\n",
    'c.ts': '',
    'shared.ts': "import './more'\nimport './a'\n",
    'more.ts': "import './shared'\n",
  }
  const { manifest, outDir } = registry(kit(files), source({ include: ['?.ts'] }))
  const own = ['shared.ts', 'more.ts']
  assert.deepEqual(manifest.items.a.files, ['a.ts', ...own])
  assert.deepEqual(manifest.items.a.registryDependencies, ['b', 'c'])
  assert.deepEqual(manifest.items.b.files, ['b.ts', ...own])
  assert.deepEqual(manifest.items.b.registryDependencies, ['a'])
  const { output } = await cli(outDir, app(), ['add', 'b', '--dry-run'])
  assert.match(output, /^kit 1\.4\.0: add b, a, c\n/)
})

test('the registry installs only the packages that the app needs, with their ranges', () => {
  const main = [
    "import 'node:fs'",
    "import 'node:a-later-version'",
    "import 'path/posix'",
    "import '@glimmer/component'",
    "import '@ember/service'",
    "import 'ignored/sub'",
    "import 'zod/v4'",
    "import 'both'",
    "import '@kit/other'",
    "import '@kit/peer'",
    "import '@kit/kit/sub'",
  ].join('\n')
  const { manifest } = registry(
    {
      ...kit(
        { 'main.ts': main },
        {
          dependencies: { zod: '^4.0.0', both: '^2.0.0', '@kit/other': 'workspace:^', unused: '1' },
          peerDependencies: { both: '^1.0.0', '@kit/peer': '^0.5.0', '@glimmer/component': '^2' },
        },
      ),
      'packages/other/package.json': { name: '@kit/other', version: '5.0.0' },
      'packages/peer/package.json': { name: '@kit/peer', version: '6.0.0' },
    },
    { ...source({ items: { main: 'main.ts' } }), ignore: ['ignored'] },
  )
  assert.deepEqual(manifest.dependencies, {
    '@kit/kit': '^3.1.0',
    '@kit/other': '^5.0.0',
    '@kit/peer': '^0.5.0',
    both: '^2.0.0',
    zod: '^4.0.0',
  })
  assert.deepEqual(Object.keys(manifest.dependencies), manifest.items.main.dependencies)
})

test('the packages of the repo come from pnpm-workspace.yaml, or from packages/', () => {
  const tree = {
    ...kit({ 'main.ts': '' }),
    'packages/no-name/package.json': { version: '1.0.0' },
    'packages/no-package/readme.md': '',
    'packages/file.txt': '',
    'packages/old/package.json': { name: 'old', version: '1.0.0' },
    'tools/one/package.json': { name: 'one', version: '1.0.0' },
    'site/package.json': { name: 'site', version: '1.0.0' },
  }
  const config = source({ items: { main: 'main.ts' } })
  assert.deepEqual(registry(tree, config).manifest.workspace, ['@kit/kit', 'old'])
  const yaml = `packages:\n  - "tools/*" # tools\n  - 'packages/*'\n  - site\n  - tools/*\n  - '!packages/old'\n  - gone/*\n  - gone\n`
  assert.deepEqual(registry({ ...tree, 'pnpm-workspace.yaml': yaml }, config).manifest.workspace, [
    '@kit/kit',
    'old',
    'one',
    'site',
  ])
})

test('the first .d.ts file that declares a package, or an entry of it, goes with the item', () => {
  const files = {
    'main.ts': "import 'untyped/sub'\nimport 'untyped'\nimport 'fs'\n",
    'a.d.ts': "declare module 'untyped' {}\n",
    'b.d.ts': 'declare module \'untyped\' {}\ndeclare module "untyped/sub" {}\n',
    'c/c.d.ts': "import '../helper'\ndeclare module 'fs' {}\n",
    'd.d.ts': "declare module 'fs' {}\n",
    'helper.ts': '',
  }
  const { manifest } = registry(
    kit(files, { dependencies: { untyped: '^1.0.0' } }),
    source({ items: { main: 'main.ts' } }),
  )
  assert.deepEqual(manifest.items.main.files, [
    'main.ts',
    'b.d.ts',
    'a.d.ts',
    'c/c.d.ts',
    'helper.ts',
  ])
  assert.deepEqual(manifest.items.main.dependencies, ['untyped'])
})

test('the registry stops on a config that is not complete, and on a file that does not exist', () => {
  for (const key of ['command', 'config', 'path', 'noun', 'sources']) {
    const config = { ...CONFIG, [key]: undefined }
    assert.throws(() => registry(REPO, config), { message: `copy.config.json has no "${key}"` })
  }
  assert.throws(
    () => registry(kit({ 'main.ts': '' }), source({ src: 'src', items: { main: 'man.ts' } })),
    { message: 'packages/kit/src/man.ts does not exist (item "main")' },
  )
})

test('the build script needs only Node, and writes the registry next to lib/', () => {
  const root = folder({
    ...REPO,
    'packages/cli/package.json': { name: '@kit/cli', version: '1.0.0' },
  })
  const cliDir = join(root, 'packages/cli')
  cpSync(join(import.meta.dirname, '../lib'), join(cliDir, 'lib'), {
    recursive: true,
  })
  const build = config => {
    writeFileSync(join(cliDir, 'copy.config.json'), JSON.stringify(config))
    return execFileSync(process.execPath, [join(cliDir, 'lib/build-registry.mjs')], {
      encoding: 'utf8',
    })
  }
  assert.equal(build(CONFIG), 'registry: 3 components\n')
  assert.ok(existsSync(join(cliDir, 'registry/files/components/icon.gts')))
  const one = { package: 'packages/ember', items: { icon: 'components/icon.gts' } }
  assert.equal(build({ ...CONFIG, sources: [one] }), 'registry: 1 component\n')
})

test('buildRegistry reads the root and the version from the files, and replaces an old registry', () => {
  const root = folder({
    ...REPO,
    'packages/cli/package.json': { name: '@kit/cli', version: '9.8.7' },
    'packages/cli/copy.config.json': CONFIG,
    'packages/cli/registry/files/old.ts': '',
    'tools/cli/package.json': { name: '@kit/tool', version: '1.0.0' },
    'tools/cli/deep/copy.config.json': { ...CONFIG, root: '../../..' },
    'tools/cli/deep/package.json': { version: '1.2.3' },
  })
  const outDir = join(root, 'packages/cli/registry')
  const configFile = join(root, 'packages/cli/copy.config.json')
  const manifest = buildRegistry({ configFile, outDir })
  assert.equal(manifest.version, '9.8.7')
  assert.deepEqual(manifest.notes, CONFIG.notes)
  assert.ok(!existsSync(join(outDir, 'files/old.ts')))
  assert.equal(
    readFileSync(join(outDir, 'manifest.json'), 'utf8'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  // With no outDir it writes nothing, and the caller can give the version.
  const deep = join(root, 'tools/cli/deep/copy.config.json')
  assert.equal(buildRegistry({ configFile: deep }).version, '1.2.3')
  assert.equal(buildRegistry({ configFile: deep, version: '4.0.0' }).version, '4.0.0')
  assert.ok(!existsSync(join(root, 'tools/cli/registry')))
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

/** The package manager that `add` uses in a folder of this tree. */
async function managerIn(tree, cwd) {
  const { outDir } = registry()
  const { installs } = await cli(outDir, join(folder(tree), cwd), ['add', 'icon'])
  return installs[0].pm
}

/** A Git repo that is a monorepo, with one app in apps/web. */
const MONOREPO = { '.git/HEAD': 'ref: refs/heads/main\n', 'apps/web/package.json': {} }

test('add finds the lockfile of a monorepo from the folder of the app', async () => {
  for (const [file, pm] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'],
  ]) {
    assert.equal(await managerIn({ ...MONOREPO, [file]: '' }, 'apps/web'), pm, file)
  }
  assert.equal(await managerIn({ ...MONOREPO, 'apps/yarn.lock': '' }, 'apps/web'), 'yarn')
})

test('add reads packageManager of a package.json when a folder has no lockfile', async () => {
  const named = packageManager => ({ ...MONOREPO, 'package.json': { packageManager } })
  assert.equal(await managerIn(named('pnpm@9.1.0+sha512.abc'), 'apps/web'), 'pnpm')
  assert.equal(await managerIn(named('yarn@4.5.0'), 'apps/web'), 'yarn')
  // The lockfile of the same folder wins.
  assert.equal(await managerIn({ ...named('yarn@4.5.0'), 'bun.lock': '' }, 'apps/web'), 'bun')
  // Only the name of a package manager is a command to run.
  for (const other of ['rm@1.0.0', 'constructor@1.0.0', 'pnpm', 9]) {
    assert.equal(await managerIn(named(other), 'apps/web'), 'npm', String(other))
  }
  // A parent package.json that is not valid does not stop the command.
  assert.equal(await managerIn({ ...MONOREPO, 'package.json': '{' }, 'apps/web'), 'npm')
})

test('the package manager nearest to the app wins', async () => {
  const tree = { ...MONOREPO, 'pnpm-lock.yaml': '' }
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    assert.equal(await managerIn({ ...tree, [`apps/web/${file}`]: '{}' }, 'apps/web'), 'npm', file)
  }
  const named = { ...tree, 'apps/web/package.json': { packageManager: 'yarn@4.5.0' } }
  assert.equal(await managerIn(named, 'apps/web'), 'yarn')
})

test('add does not look for a lockfile above the Git repo, or with no Git repo', async () => {
  // A submodule or a worktree has a `.git` file.
  const nested = {
    ...MONOREPO,
    'pnpm-lock.yaml': '',
    'apps/web/.git': 'gitdir: elsewhere\n',
    'apps/web/src/package.json': {},
  }
  assert.equal(await managerIn(nested, 'apps/web/src'), 'npm')
  const plain = { 'pnpm-lock.yaml': '', 'apps/web/package.json': {} }
  assert.equal(await managerIn(plain, 'apps/web'), 'npm')
})

test('add does not take a lockfile from the home folder', async () => {
  const { outDir } = registry()
  const home = folder({ ...MONOREPO, 'pnpm-lock.yaml': '' })
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  try {
    // The home folder is a Git repo (dotfiles), and the app in it is not.
    const below = await cli(outDir, join(home, 'apps/web'), ['add', 'icon'])
    assert.equal(below.installs[0].pm, 'npm')
    // An app that is the home folder itself still has its own lockfile.
    const same = await cli(outDir, home, ['add', 'icon'])
    assert.equal(same.installs[0].pm, 'pnpm')
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('add updates a package of the repo when the app has an older range, and no other package', async () => {
  const { outDir } = registry()
  const cwd = app({ '@kit/core': '^2.0.0', lucide: '^0.100.0' })
  const { installs } = await cli(outDir, cwd, ['add', 'card'])
  assert.deepEqual(installs[0].specs, ['@kit/core@^2.3.0'])
  const current = app({ '@kit/core': '^2.3.0', lucide: '^0.100.0' })
  assert.deepEqual((await cli(outDir, current, ['add', 'card'])).installs, [])
})

/** What `add card` installs of @kit/core when the app has `have` and this version needs `need`. */
async function updateOf(have, need) {
  const core = { name: '@kit/core', version: need }
  const { outDir } = registry({ ...REPO, 'packages/core/package.json': core })
  const cwd = app({ '@kit/core': have, lucide: '^0.474.0' })
  const { installs } = await cli(outDir, cwd, ['add', 'card'])
  return installs.flatMap(({ specs }) => specs)
}

test('add updates a package of the repo from a prerelease, in the order of semver', async () => {
  // From the oldest to the newest.
  const versions = [
    '1.9.9',
    '2.0.0-alpha',
    '2.0.0-alpha.1',
    '2.0.0-beta',
    '2.0.0-beta.2',
    '2.0.0-beta.10',
    '2.0.0-beta.-x',
    '2.0.0-beta.x',
    '2.0.0-rc.1',
    '2.0.0',
    '2.3.0',
  ]
  for (const [i, have] of versions.entries()) {
    for (const [j, need] of versions.entries()) {
      const expected = i < j ? [`@kit/core@^${need}`] : []
      assert.deepEqual(await updateOf(`^${have}`, need), expected, `${have} to ${need}`)
    }
  }
})

test('add does not update a range that has no order', async () => {
  // A snapshot release (0.0.0-<tag>) is not older than a release: the user pinned it.
  for (const have of ['workspace:*', 'latest', '^2', '>=1.0.0', '1.0.0+build', '0.0.0-next-2026']) {
    assert.deepEqual(await updateOf(have, '2.3.0'), [], have)
  }
  assert.deepEqual(await updateOf('0.0.0', '2.3.0'), ['@kit/core@^2.3.0'])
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

test('add asks only when the input and the output are both a terminal', async t => {
  const { outDir } = registry()
  for (const stream of [process.stdin, process.stdout]) {
    const before = Object.getOwnPropertyDescriptor(stream, 'isTTY')
    t.after(() => (before ? Object.defineProperty(stream, 'isTTY', before) : delete stream.isTTY))
  }
  for (const [input, output] of [
    [true, true],
    [true, undefined],
    [undefined, true],
    [undefined, undefined],
  ]) {
    const cwd = app({ lucide: '^0.474.0' })
    await cli(outDir, cwd, ['add', 'icon'])
    const target = join(cwd, 'app/kit/components/icon.gts')
    writeFileSync(target, 'mine\n')
    Object.defineProperty(process.stdin, 'isTTY', { value: input, configurable: true })
    Object.defineProperty(process.stdout, 'isTTY', { value: output, configurable: true })
    let questions = 0
    await run(['add', 'icon'], {
      cwd,
      registryDir: outDir,
      stdout: () => {},
      stderr: () => {},
      confirm: async () => (questions++, true),
    })
    const both = Boolean(input && output)
    assert.equal(questions, both ? 1 : 0, `stdin ${input}, stdout ${output}`)
    const theirs = REPO['packages/ember/src/components/icon.gts']
    assert.equal(readFileSync(target, 'utf8'), both ? theirs : 'mine\n')
  }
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
  assert.deepEqual([dry.code, view.code, diff.code], [0, 0, 0])
  assert.ok(!existsSync(join(cwd, 'app/kit')))
  assert.ok(!existsSync(join(cwd, 'kit.json')))

  const unknown = await cli(outDir, cwd, ['add', 'icon', '--diff', 'nope.gts'])
  assert.equal(unknown.code, 1)
})

test('add stops when --cwd is not a folder, and writes nothing', async () => {
  const { outDir } = registry()
  const cwd = app()
  for (const name of ['nope', 'package.json', 'package.json/nope']) {
    for (const flags of [[], ['--dry-run'], ['--view']]) {
      const { code, output } = await cli(outDir, cwd, ['add', 'icon', '--cwd', name, ...flags])
      assert.equal(code, 1)
      assert.equal(
        output,
        `${join(cwd, name)} is not a folder. Give the folder of the app with --cwd.\n`,
      )
    }
  }
  assert.ok(!existsSync(join(cwd, 'nope')))
})

test('--path sets the folder, and the record keeps it', async () => {
  const { outDir } = registry()
  const cwd = app()
  await cli(outDir, cwd, ['add', 'icon', '--path', 'app/ui'])
  assert.ok(existsSync(join(cwd, 'app/ui/components/icon.gts')))
  for (const other of ['app/other', '']) {
    const moved = await cli(outDir, cwd, ['add', 'icon', '--path', other])
    assert.equal(moved.code, 1, `--path '${other}'`)
    assert.match(moved.output, /kit\.json keeps the copies in app\/ui/)
  }
  assert.ok(!existsSync(join(cwd, 'components')))
  const outside = await cli(outDir, app(), ['add', 'icon', '--path', '../x'])
  assert.equal(outside.code, 1)
})

test('a record with no path takes --path, or the default path', async () => {
  const { outDir } = registry()
  const icon = 'components/icon.gts'
  for (const record of ['{}', '{"path":null}', '{"path":9}', '[]']) {
    for (const [args, path] of [
      [['--path', 'src/x'], 'src/x'],
      [[], 'app/kit'],
    ]) {
      const cwd = app()
      writeFileSync(join(cwd, 'kit.json'), record)
      assert.equal((await cli(outDir, cwd, ['add', 'icon', ...args])).code, 0, record)
      assert.ok(existsSync(join(cwd, path, icon)))
      const { path: kept, files } = JSON.parse(readFileSync(join(cwd, 'kit.json'), 'utf8'))
      assert.equal(kept, path)
      assert.deepEqual(Object.keys(files), [icon])
    }
  }
})

test('the message of a JSON file that is not valid names the file', async () => {
  const { outDir } = registry()
  for (const [file, text] of [
    ['kit.json', '<<<<<<< HEAD\n{}\n'],
    ['package.json', '{ "name": "my-app", }'],
  ]) {
    const cwd = app()
    writeFileSync(join(cwd, file), text)
    await assert.rejects(cli(outDir, cwd, ['add', 'icon']), error => {
      assert.ok(error instanceof SyntaxError)
      assert.ok(error.message.startsWith(`${join(cwd, file)} is not valid JSON: `), error.message)
      return true
    })
    assert.equal(readFileSync(join(cwd, file), 'utf8'), text)
    assert.ok(!existsSync(join(cwd, 'app/kit')))
  }
})

test('--path takes a folder of the app that starts with two dots, and no folder outside', async () => {
  const { outDir } = registry()
  const inside = app()
  assert.equal((await cli(outDir, inside, ['add', 'icon', '--path', '..foo'])).code, 0)
  assert.ok(existsSync(join(inside, '..foo/components/icon.gts')))
  const cwd = app()
  for (const path of ['..', '../x', 'a/../..', '..foo/../../x', join(cwd, 'x')]) {
    const { code, output } = await cli(outDir, cwd, ['add', 'icon', '--path', path])
    assert.equal(code, 1, path)
    assert.equal(
      output,
      `The copies' path must be inside the app, relative to it: "${path}" isn't.\n`,
    )
  }
  assert.ok(!existsSync(join(cwd, 'kit.json')))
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

/** A registry of one package with these source files, where each `.ts` or `.css` file is an item. */
function kitRegistry(files, config = {}) {
  return registry(kit(files), { ...source({ include: ['*.{ts,css}'] }), notes: [], ...config })
}
const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
/** Seven items, a to g, of one style sheet each. */
const SEVEN = Object.fromEntries(LETTERS.map(name => [`${name}.css`, `.${name} {}\n`]))

test('help, the version and the command line that is not complete', async () => {
  const { outDir } = registry()
  const cwd = app()
  const { output: help } = await cli(outDir, cwd, ['help'])
  assert.match(help, /^Usage: kit add \[components\.\.\.\] \[options\]\n {7}kit list\n/)
  assert.match(
    help,
    /--path <path> {4}where the files go \(default: kit\.json's path, or app\/kit\)/,
  )
  for (const args of [['-h'], ['--help'], ['add', '-h'], ['add', 'nope', '--help'], ['x', '-h']]) {
    assert.deepEqual(await cli(outDir, cwd, args), { code: 0, output: help, ...NOTHING }, args)
  }
  assert.deepEqual(await cli(outDir, cwd, []), { code: 1, output: help, ...NOTHING })
  for (const [args, output] of [
    [['-v'], '1.4.0\n'],
    [['--version'], '1.4.0\n'],
    [['list'], 'button\ncard\nicon\n'],
  ]) {
    assert.deepEqual(await cli(outDir, cwd, args), { code: 0, output, ...NOTHING }, args)
  }
  for (const [args, message] of [
    [['add', 'icon', '--path'], '--path needs a value'],
    [['add', '-c'], '-c needs a value'],
    [['list', '--nope'], 'Unknown option --nope'],
    [['add', 'icon', '--diff', '-x.gts'], 'Unknown option -x.gts'],
    [['add', '--constructor'], 'Unknown option --constructor'],
    [['constructor'], 'Unknown command "constructor".'],
    [['add'], 'Name a component to add, or pass --all.'],
  ]) {
    const expected = { code: 1, output: `${message}\n\n${help}`, ...NOTHING }
    assert.deepEqual(await cli(outDir, cwd, args), expected, args)
  }
})

test('an error goes to stderr, and all other text to stdout', async () => {
  const { outDir } = registry()
  const streams = async args => {
    const texts = { stdout: '', stderr: '' }
    await run(args, {
      cwd: app(),
      registryDir: outDir,
      stdout: text => (texts.stdout += text),
      stderr: text => (texts.stderr += text),
    })
    return Object.keys(texts).filter(name => texts[name] !== '')
  }
  for (const args of [['x'], ['add'], ['add', 'x'], ['add', '-x'], ['add', 'icon', '-p', '..']]) {
    assert.deepEqual(await streams(args), ['stderr'], args)
  }
  for (const args of [[], ['help'], ['list'], ['add', 'icon', '--view']]) {
    assert.deepEqual(await streams(args), ['stdout'], args)
  }
})

test('an unknown name gives at most five names that are near it', async () => {
  const { outDir } = kitRegistry({ ...SEVEN, 'long-name.ts': '' })
  const unknown = async name => (await cli(outDir, app(), ['add', 'a', name])).output
  const see = 'Run `kit list` to see them all.\n'
  assert.equal(await unknown('h'), `Unknown component "h". Did you mean: a, b, c, d, e?\n${see}`)
  assert.equal(await unknown('name'), `Unknown component "name". Did you mean: long-name?\n${see}`)
  // At most two letters that are different, missing or too many.
  for (const name of ['lnog-name', 'lg-name', 'long-namexy']) {
    const hint = `Unknown component "${name}". Did you mean: long-name?\n${see}`
    assert.equal(await unknown(name), hint)
  }
  assert.equal(await unknown('g-name-x'), `Unknown component "g-name-x".\n${see}`)
  assert.equal(await unknown('constructor'), `Unknown component "constructor".\n${see}`)
})

test('--silent mutes the output, and not an error', async () => {
  const { outDir } = registry()
  const cwd = app()
  assert.equal((await cli(outDir, cwd, ['add', 'icon', '--silent'])).output, '')
  assert.ok(existsSync(join(cwd, 'app/kit/components/icon.gts')))
  assert.match((await cli(outDir, cwd, ['add', 'x', '-s'])).output, /^Unknown component "x"/)
})

test('--dry-run shows the status of each file and the packages', async () => {
  const { outDir } = kitRegistry(SEVEN)
  const cwd = folder({
    'app/kit/a.css': '.a {}\r\n\r\n',
    'app/kit/b.css': 'old\n',
    'app/kit/c.css': 'mine\n',
    'kit.json': { path: 'app/kit', files: { 'b.css': sha('old\n'), 'c.css': sha('old\n') } },
  })
  const { output } = await cli(outDir, cwd, ['add', 'd', 'c', 'b', 'a', '--dry-run'])
  assert.equal(
    output,
    'kit 1.4.0: add d, c, b, a\n\n' +
      '  create     app/kit/d.css\n' +
      '  overwrite  app/kit/c.css\n' +
      '  update     app/kit/b.css\n' +
      '  unchanged  app/kit/a.css\n' +
      '\nNo npm packages to install.\n',
  )
  assert.ok(!existsSync(join(cwd, 'app/kit/d.css')))
})

test('--view and --diff with no file show five files, and say how many more there are', async () => {
  const { outDir } = kitRegistry(SEVEN)
  const cwd = app()
  const shown = output => [...output.matchAll(/^(?:\/\/|---) app\/kit\/(\w)\.css/gm)].map(m => m[1])
  const view = await cli(outDir, cwd, ['add', '--all', '--view'])
  assert.deepEqual(shown(view.output), LETTERS.slice(0, 5))
  assert.match(view.output, /\n… and 2 more files\.\n$/)
  const diff = await cli(outDir, cwd, ['add', '-a', '--diff'])
  assert.deepEqual(shown(diff.output), LETTERS.slice(0, 5))
  assert.match(diff.output, /\n… and 2 more changed files\. Name one: --diff <file>\.\n$/)
  // With five files there are no more. An item after the flag is not a file.
  const five = await cli(outDir, cwd, ['add', '--view', ...LETTERS.slice(0, 5)])
  assert.deepEqual(shown(five.output), LETTERS.slice(0, 5))
  assert.doesNotMatch(five.output, /more/)
  const fiveDiffs = await cli(outDir, cwd, ['add', '--diff', ...LETTERS.slice(0, 5)])
  assert.deepEqual(shown(fiveDiffs.output), LETTERS.slice(0, 5))
  assert.doesNotMatch(fiveDiffs.output, /more|No changes/)
})

test('--view and --diff take the path of a file or its name', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const files = Object.fromEntries(names.map(name => [`${name}/same.css`, `.${name} {}\n`]))
  const { outDir } = registry(kit(files), {
    ...source({ items: Object.fromEntries(names.map(name => [name, `${name}/same.css`])) }),
    notes: [],
  })
  const cwd = app()
  const add = (...args) => cli(outDir, cwd, ['add', '--all', ...args])
  for (const file of ['b/same.css', './b/same.css', 'app/kit/b/same.css', 'b\\same.css']) {
    assert.equal((await add('--view', file)).output, '// app/kit/b/same.css\n.b {}\n\n', file)
  }
  // A name that six files have: --view shows five of them, and --diff shows them all.
  assert.equal((await add('--view', 'same.css')).output.match(/^\/\//gm).length, 5)
  assert.equal((await add('--diff', 'same.css')).output.match(/^---/gm).length, 6)
  for (const flag of ['--view', '--diff']) {
    const { code, output } = await add(flag, 'nope.css')
    assert.equal(code, 1)
    assert.equal(
      output,
      `nope.css isn't one of the files this adds:\n${names.map(n => `  app/kit/${n}/same.css\n`).join('')}`,
    )
  }
})

test('--diff shows only the files that changed', async () => {
  const { outDir } = kitRegistry(SEVEN)
  const cwd = folder({ 'app/kit/a.css': '.a {}\n', 'app/kit/b.css': 'mine\n' })
  const { output } = await cli(outDir, cwd, ['add', 'a', 'b', '--diff'])
  assert.equal(
    output,
    '--- app/kit/b.css (yours)\n+++ app/kit/b.css (1.4.0)\n@@ -1,1 +1,1 @@\n-mine\n+.b {}\n',
  )
  assert.equal((await cli(outDir, cwd, ['add', 'a', '--diff'])).output, 'No changes.\n')
  assert.equal((await cli(outDir, cwd, ['add', 'b', '--diff', 'b.css'])).output, output)
})

test('add writes, keeps and reports each file by its status', async () => {
  const { outDir } = kitRegistry(SEVEN)
  const cwd = folder({
    'app/kit/a.css': '.a {}\r\n',
    'app/kit/b.css': 'old\r\n',
    'app/kit/c.css': 'mine\n',
    'app/kit/d.css': 'mine\n',
    'app/kit/e.css': 'mine\n',
    'kit.json': {
      path: 'app/kit',
      files: { 'z.css': 'z', 'c.css': sha('old\n'), 'b.css': sha('old\n') },
      more: 1,
    },
  })
  const asked = []
  const out = []
  const code = await run(['add', 'e', 'd', 'c', 'b', 'a', 'f'], {
    cwd,
    registryDir: outDir,
    isTTY: true,
    stdout: text => out.push(text),
    confirm: async question => (asked.push(question.split(' ')[0]), question.includes('/c.css')),
  })
  assert.equal(code, 0)
  assert.deepEqual(asked, ['app/kit/e.css', 'app/kit/d.css', 'app/kit/c.css'])
  assert.equal(
    out.join(''),
    'Updated app/kit/c.css\nUpdated app/kit/b.css\nCreated app/kit/f.css\n' +
      '\nSkipped 2 changed files (yours are kept):\n  app/kit/e.css\n  app/kit/d.css\n' +
      'Compare with --diff <file>, then take this version with --overwrite.\n',
  )
  const read = file => readFileSync(join(cwd, file), 'utf8')
  assert.equal(read('app/kit/a.css'), '.a {}\r\n')
  assert.equal(read('app/kit/b.css'), '.b {}\n')
  assert.equal(read('app/kit/e.css'), 'mine\n')
  // The record is sorted, and a file that was kept has its old record, or none.
  const files = {
    'a.css': sha('.a {}\n'),
    'b.css': sha('.b {}\n'),
    'c.css': sha('.c {}\n'),
    'f.css': sha('.f {}\n'),
    'z.css': 'z',
  }
  assert.equal(read('kit.json'), `${JSON.stringify({ path: 'app/kit', files }, null, 2)}\n`)
})

test('with no terminal, or with --yes, add keeps a changed file and asks nothing', async () => {
  const { outDir } = kitRegistry(SEVEN)
  const cwd = folder({ 'app/kit/a.css': 'mine\n' })
  for (const [args, isTTY] of [
    [['add', 'a'], false],
    [['add', 'a', '-y'], true],
  ]) {
    const { output, questions } = await cli(outDir, cwd, args, { isTTY, answer: true })
    assert.deepEqual(questions, [])
    assert.match(output, /^\nSkipped 1 changed file \(yours are kept\):\n {2}app\/kit\/a\.css\n/)
    assert.doesNotMatch(output, /up to date/)
  }
  const { questions, output } = await cli(outDir, cwd, ['add', 'a', '-o'], { isTTY: true })
  assert.deepEqual(questions, [])
  assert.equal(output, 'Updated app/kit/a.css\n')
})

test('add installs once, in order, and reads both kinds of dependencies of the app', async () => {
  const dependencies = { zod: '^4.0.0', b: '^1.0.0', a: '^1.0.0', '@kit/two': 'workspace:*' }
  const { outDir } = registry(
    {
      ...kit(
        {
          'main.ts': Object.keys(dependencies)
            .map(name => `import '${name}'\n`)
            .join(''),
        },
        { dependencies },
      ),
      'packages/two/package.json': { name: '@kit/two', version: '2.0.0' },
    },
    { ...source({ items: { main: 'main.ts' } }), notes: [{ unless: 'zod', text: 'Add zod.' }] },
  )
  const { output, installs } = await cli(outDir, app(), ['add', 'main'])
  const specs = ['@kit/two@^2.0.0', 'a@^1.0.0', 'b@^1.0.0', 'zod@^4.0.0']
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0].specs, specs)
  assert.match(
    output,
    new RegExp(`\n\nInstalling ${specs.join(' ').replace(/\^/g, '\\^')} with pnpm…\n`),
  )
  assert.match(output, /\nAdd zod\.\n/)

  const has = folder({
    'package.json': {
      devDependencies: { zod: '^3.0.0', typescript: '^5.0.0', '@kit/two': '^9.0.0', a: '1' },
      dependencies: { '@kit/two': '^1.0.0' },
    },
  })
  const second = await cli(outDir, has, ['add', 'main', '--dry-run'])
  assert.match(second.output, /\nWould install: @kit\/two@\^2\.0\.0 b@\^1\.0\.0\n$/)
  const third = await cli(outDir, has, ['add', 'main'])
  assert.doesNotMatch(third.output, /Add zod|TypeScript/)
})

test('add sorts the packages of all the items', async () => {
  const { outDir } = registry(
    kit(
      { 'one.ts': "import 'zod'\n", 'two.ts': "import 'a'\n" },
      { dependencies: { zod: '^4.0.0', a: '^1.0.0' } },
    ),
    source({ include: ['*.ts'] }),
  )
  const { installs } = await cli(outDir, app(), ['add', 'one', 'two'])
  assert.deepEqual(installs[0].specs, ['a@^1.0.0', 'zod@^4.0.0'])
})

test('add runs the package manager in the folder of the app, and stops when it fails', async () => {
  const { outDir } = registry()
  const bin = folder({
    npm: '#!/bin/sh\necho "$@" > installed.txt\nexit "$NPM_CODE"\n',
    'npm.cmd': '@echo %* > installed.txt\r\n@exit /b %NPM_CODE%\r\n',
  })
  chmodSync(join(bin, 'npm'), 0o755)
  const saved = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${saved}`
  const add = async npmCode => {
    const cwd = folder({ 'package.json': {} })
    process.env.NPM_CODE = npmCode
    const code = await run(['add', 'icon', '--silent'], { cwd, registryDir: outDir, isTTY: false })
    return { code, installed: readFileSync(join(cwd, 'installed.txt'), 'utf8') }
  }
  try {
    const { code, installed } = await add('0')
    assert.equal(code, 0)
    assert.match(installed, /^install "?lucide@\^0\.474\.0"?\s*$/)
    await assert.rejects(add('3'), { message: 'npm could not install lucide@^0.474.0' })
  } finally {
    process.env.PATH = saved
    delete process.env.NPM_CODE
  }
})

test('the TypeScript note is only for copies that are TypeScript', async () => {
  const { outDir } = kitRegistry({ 'a.css': '', 'b.ts': '' })
  assert.equal((await cli(outDir, app(), ['add', 'a'])).output, 'Created app/kit/a.css\n')
  assert.match((await cli(outDir, app(), ['add', 'a', 'b'])).output, /The copies are TypeScript/)
})

test('unifiedDiff writes the hunks as diff -u does', () => {
  const lines = (...parts) => parts.map(part => `${part}\n`).join('')
  const numbers = Array.from({ length: 20 }, (_, i) => String(i + 1))
  const change = (...at) => lines(...numbers.map(n => (at.includes(Number(n)) ? 'x' : n)))
  const headers = (yours, theirs) => unifiedDiff('f', yours, theirs).match(/^@@.*$/gm)
  // Three lines of context, fewer at the start and at the end.
  assert.deepEqual(headers(lines(...numbers), change(10)), ['@@ -7,7 +7,7 @@'])
  assert.deepEqual(headers(lines(...numbers), change(2)), ['@@ -1,5 +1,5 @@'])
  assert.deepEqual(headers(lines(...numbers), change(20)), ['@@ -17,4 +17,4 @@'])
  // Two changes are one hunk when their contexts touch.
  assert.deepEqual(headers(lines(...numbers), change(5, 10)), ['@@ -2,12 +2,12 @@'])
  assert.deepEqual(headers(lines(...numbers), change(5, 11)), ['@@ -2,13 +2,13 @@'])
  assert.deepEqual(headers(lines(...numbers), change(5, 12)), [
    '@@ -2,7 +2,7 @@',
    '@@ -9,7 +9,7 @@',
  ])
  // The shortest diff: it keeps the last line.
  assert.equal(
    unifiedDiff('f', 'p\nc\n', 'q\nr\nc\n'),
    '--- f (yours)\n+++ f (new)\n@@ -1,2 +1,3 @@\n-p\n+q\n+r\n c\n',
  )
  // A new file, a new line at the start, and a file with no lines left.
  assert.equal(
    unifiedDiff('f', '', 'a\nb\n'),
    '--- f (yours)\n+++ f (new)\n@@ -0,0 +1,2 @@\n+a\n+b\n',
  )
  assert.equal(
    unifiedDiff('f', 'b\nc\n', 'a\nb\n'),
    '--- f (yours)\n+++ f (new)\n@@ -1,2 +1,2 @@\n+a\n b\n-c\n',
  )
  assert.equal(
    unifiedDiff('f', 'a\nb\nc\nd\n', 'c\nd\na\nb\n'),
    '--- f (yours)\n+++ f (new)\n@@ -1,4 +1,4 @@\n-a\n-b\n c\n d\n+a\n+b\n',
  )
})

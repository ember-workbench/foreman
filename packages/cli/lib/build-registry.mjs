#!/usr/bin/env node
// Builds the registry that `add` copies from. It reads copy.config.json next to the package of
// the CLI, finds the items (the source files that a user can copy into an app), follows the
// relative imports of each item, and writes the files and manifest.json into registry/. The
// `build` and `prepack` scripts of the CLI package run it, so the package holds the source of
// its own version. The registry is build output, and git ignores it.
//
// This file is the same in each Ember Workbench library. Change the copy in each repo together.
//
//   node lib/build-registry.mjs   from the CLI package: reads ./copy.config.json, writes ./registry
//
// copy.config.json:
//
//   {
//     "command": "ember-formwright",      // the command, as the messages name it
//     "config": "formwright.json",        // the record of the copies in the app
//     "path": "app/formwright",           // where the copies go by default
//     "noun": "component",                // what one item is
//     "root": "../..",                    // the repo root, from this file (the default)
//     "sources": [
//       {
//         "package": "packages/ember",    // a package of the repo, from the root
//         "src": "src",                   // the default
//         "as": "",                       // its folder in the copies (default: the folder name
//                                         // of the package, or "" when there is one source)
//         "include": ["components/**/*.gts"],   // the entry file of each item, from src
//         "exclude": ["**/-private/**"],
//         "items": { "form": "form.ts" },       // more items: name → entry file
//         "prefix": ""                    // put before the name of each item of this source
//       }
//     ],
//     "ignore": [],                       // packages that a copy imports but does not install
//     "notes": [{ "unless": "@ember-joinery/ember", "text": "…" }]   // after add, when the
//                                         // app does not have that package
//                                         // ("items": [...]: only when add copies one of them)
//   }
//
// manifest.json:
//
//   {
//     "version": "1.2.0", "command": "…", "config": "…", "path": "…", "noun": "…", "notes": [],
//     "workspace": ["@scope/core"],                 // the packages of the repo
//     "dependencies": { "@scope/core": "^1.2.0", "zod": "^4.1.0" },
//     "items": {
//       "input": {
//         "package": "@scope/ember",
//         "files": ["components/input.gts", "helpers.ts"],
//         "registryDependencies": ["label"],         // items that it imports
//         "dependencies": ["@scope/core"]            // npm packages that its files import
//       }
//     }
//   }
//
// A copy keeps the layout of src/ (under the `as` folder), so relative imports stay valid.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONFIG_FILE = 'copy.config.json'

/** The package that an import specifier names: `@scope/name/sub` → `@scope/name`. */
export const packageName = spec =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/')

/**
 * The specifiers of the static imports, the re-exports and the dynamic imports of a module, in
 * either kind of quotes.
 */
export const imports = source => {
  // Without comments, whose quotes (`it's`) would end a match early. No specifier holds `//`.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  return [
    ...[
      ...code.matchAll(
        /^\s*(?:import|export)\b[^'"]*?\bfrom\s+(['"])([^'"]+)\1|^\s*import\s+(['"])([^'"]+)\3/gm,
      ),
    ].map(match => match[2] ?? match[4]),
    ...[...code.matchAll(/\bimport\(\s*(['"])([^'"]+)\1\s*\)/g)].map(match => match[2]),
  ]
}

/** The packages that come with an Ember app, or that only tests use. A copy does not install them. */
const PROVIDED = new Set([
  'ember-source',
  '@glimmer/component',
  '@glimmer/tracking',
  '@ember/test-helpers',
  '@embroider/addon-shim',
  '@embroider/macros',
  '@glint/template',
  'decorator-transforms',
])

/** The modules of ember-source, such as `@ember/service`. A copy does not install them. */
const EMBER_MODULE = /^@(?:ember|glimmer)\//

const CODE = /\.(?:[cm]?[jt]sx?|g[jt]s)$/
const TEST = /(?:\.test|\.spec|-test)\.[^/]+$/

/** The pattern of a character of a glob, and the new brace depth. A brace group is `(?:a|b)`. */
function charToken(c, braces) {
  if (c === '{') return { out: '(?:', braces: braces + 1 }
  if (c === '}' && braces > 0) return { out: ')', braces: braces - 1 }
  if (c === ',' && braces > 0) return { out: '|', braces }
  return { out: c.replace(/[.+^$()|[\]{}\\]/g, '\\$&'), braces }
}

/** The pattern of the glob text at `i`, how many characters it has, and the new brace depth. */
function globToken(glob, i, braces) {
  if (glob.startsWith('**/', i)) return { out: '(?:.*/)?', length: 3, braces }
  if (glob.startsWith('**', i)) return { out: '.*', length: 2, braces }
  if (glob[i] === '*') return { out: '[^/]*', length: 1, braces }
  if (glob[i] === '?') return { out: '[^/]', length: 1, braces }
  return { ...charToken(glob[i], braces), length: 1 }
}

/** A glob as a regular expression: `**` is any number of folders, `*` is part of one name. */
export function globPattern(glob) {
  let out = ''
  let braces = 0
  for (let i = 0; i < glob.length;) {
    const token = globToken(glob, i, braces)
    out += token.out
    braces = token.braces
    i += token.length
  }
  return new RegExp(`^${out}$`)
}

/** The name of an item: its file name with no extension, or the folder name of an index file. */
export function itemName(file) {
  const name = posix.basename(file).replace(/\.[^.]+$/, '')
  return name === 'index' && posix.dirname(file) !== '.'
    ? posix.basename(posix.dirname(file))
    : name
}

/** The files under a folder, as posix paths relative to it. */
function filesOf(dir) {
  return readdirSync(dir, { recursive: true })
    .map(file => String(file).split(sep).join('/'))
    .filter(file => statSync(join(dir, file)).isFile())
    .sort()
}

/** The files that a relative specifier can name, in the order that a bundler tries them. */
function candidates(path) {
  const JS = {
    '.js': ['.ts', '.tsx', '.gts', '.gjs'],
    '.jsx': ['.tsx'],
    '.mjs': ['.mts'],
    '.cjs': ['.cts'],
  }
  const ext = posix.extname(path)
  const out = [path]
  if (JS[ext]) out.push(...JS[ext].map(other => path.slice(0, -ext.length) + other))
  for (const other of ['.ts', '.gts', '.tsx', '.js', '.gjs', '.mjs', '.mts', '.jsx']) {
    out.push(path + other)
  }
  for (const other of ['.ts', '.gts', '.js', '.gjs']) out.push(`${path}/index${other}`)
  return out
}

/** The packages of the repo by name, with their versions, from pnpm-workspace.yaml. */
function workspacePackages(root) {
  const file = join(root, 'pnpm-workspace.yaml')
  const globs = existsSync(file)
    ? [...readFileSync(file, 'utf8').matchAll(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*$/gm)]
        .map(match => match[1])
        .filter(glob => !glob.startsWith('!'))
    : ['packages/*']
  const out = new Map()
  for (const glob of globs) {
    const dirs = glob.endsWith('/*')
      ? existsSync(join(root, glob.slice(0, -2)))
        ? readdirSync(join(root, glob.slice(0, -2)), { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => join(root, glob.slice(0, -2), entry.name))
        : []
      : [join(root, glob)]
    for (const dir of dirs) {
      if (!existsSync(join(dir, 'package.json'))) continue
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.name) out.set(pkg.name, pkg.version)
    }
  }
  return out
}

/** The package names of a package.json that a copy installs, with their ranges for the app. */
function installable(pkg, range) {
  const dependencies = {}
  for (const [name, declared] of Object.entries({ ...pkg.peerDependencies, ...pkg.dependencies })) {
    if (!PROVIDED.has(name)) dependencies[name] = range(name, declared)
  }
  // The package itself, when a file of it imports one of its own entries.
  dependencies[pkg.name] = `^${pkg.version}`
  return dependencies
}

/**
 * A .d.ts file that declares an untyped package (`declare module 'js-quantities'`). An item
 * that imports the package gets the file. A pattern (`declare module '*.css'`) is not copied.
 */
function ambientModules(found, srcDir) {
  const ambient = new Map()
  for (const file of found.filter(f => f.endsWith('.d.ts'))) {
    const text = readFileSync(join(srcDir, file), 'utf8')
    for (const [, name] of text.matchAll(/declare\s+module\s+['"]([^'"*]+)['"]/g)) {
      if (!ambient.has(name)) ambient.set(name, file)
    }
  }
  return ambient
}

/** The items of a source: its globs, then the items that its config names. */
function sourceItems(source, all, srcName) {
  const include = (source.include ?? []).map(globPattern)
  const exclude = (source.exclude ?? []).map(globPattern)
  const entries = all.filter(
    file =>
      !(CODE.test(file) && TEST.test(file)) &&
      include.some(glob => glob.test(file)) &&
      !exclude.some(glob => glob.test(file)),
  )
  const items = entries.map(file => [`${source.prefix ?? ''}${itemName(file)}`, file])
  for (const [name, file] of Object.entries(source.items ?? {})) {
    if (!all.includes(file))
      throw new Error(`${source.package}/${srcName}/${file} does not exist (item "${name}")`)
    items.push([name, file])
  }
  return items
}

/** A source of the config, with its package, its files and its items. */
function loadSource(source, { root, single, range }) {
  const dir = join(root, source.package)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const srcName = source.src ?? 'src'
  const srcDir = join(dir, srcName)
  const as = source.as ?? (single ? '' : basename(source.package))
  const dependencies = installable(pkg, range)
  // A file with a test name can still be a module that a source file imports (a generated
  // `push-subscription-test.ts`), so imports resolve against it. It is never an item from a
  // glob, and it is copied only when an item imports it.
  const found = filesOf(srcDir)
  const all = found.filter(file => !file.endsWith('.d.ts'))
  const ambient = ambientModules(found, srcDir)
  const items = sourceItems(source, all, srcName)
  const files = new Set([...all, ...ambient.values()])
  return { ...source, pkg, srcName, srcDir, as, dependencies, files, ambient, items }
}

const copyPath = (source, file) => (source.as ? posix.join(source.as, file) : file)

/** Each item by name and by the copy path of its entry file. */
function indexItems(sources) {
  const byName = new Map()
  const byEntry = new Map()
  for (const source of sources) {
    for (const [name, file] of source.items) {
      const entry = copyPath(source, file)
      if (byName.has(name)) {
        throw new Error(
          `Two items have the name "${name}": ${byName.get(name).entry} and ${entry}. Give a source a "prefix", or name the item in "items".`,
        )
      }
      byName.set(name, { name, source, file, entry })
      byEntry.set(entry, name)
    }
  }
  if (byName.size === 0)
    throw new Error(`${CONFIG_FILE} gives no items: check "include" and "items"`)
  return { byName, byEntry }
}

/** The file that a relative import names. */
function resolveImport(source, from, spec) {
  const path = posix.normalize(posix.join(posix.dirname(from), spec))
  if (path.startsWith('../')) {
    throw new Error(
      `${source.package}: ${from} imports "${spec}", which is outside ${source.srcName}/`,
    )
  }
  const found = candidates(path).find(file => source.files.has(file))
  if (!found)
    throw new Error(`${source.package}: ${from} imports "${spec}", and no file has that name`)
  return found
}

/** Follows the imports of one item: its files, the items and the npm packages that it uses. */
function followItem(item, { byEntry, ignore, used }) {
  const { source } = item
  const own = []
  const others = new Set()
  const packages = new Set()

  const followRelative = (file, spec) => {
    const target = resolveImport(source, file, spec)
    const other = byEntry.get(copyPath(source, target))
    if (other !== undefined && other !== item.name) others.add(other)
    else if (other === undefined) visit(target)
  }
  const followPackage = (file, spec) => {
    const name = packageName(spec)
    const declaration = source.ambient.get(spec) ?? source.ambient.get(name)
    if (declaration !== undefined) visit(declaration)
    if (spec.startsWith('node:') || isBuiltin(spec) || PROVIDED.has(name) || ignore.has(name))
      return
    if (source.dependencies[name] !== undefined) {
      packages.add(name)
      used[name] = source.dependencies[name]
    } else if (!EMBER_MODULE.test(name)) {
      throw new Error(
        `${source.package}: ${file} imports "${spec}", which is not a dependency or a peer dependency of ${source.pkg.name}. Add it there, or to "ignore" in ${CONFIG_FILE}.`,
      )
    }
  }
  const followImport = (file, spec) => {
    if (spec.startsWith('.')) return followRelative(file, spec)
    if (spec.startsWith('#')) {
      throw new Error(
        `${source.package}: ${file} imports "${spec}". A copy cannot use the "imports" field of package.json`,
      )
    }
    followPackage(file, spec)
  }
  const visit = file => {
    if (own.includes(copyPath(source, file))) return
    own.push(copyPath(source, file))
    if (!CODE.test(file)) return
    for (const spec of imports(readFileSync(join(source.srcDir, file), 'utf8'))) {
      followImport(file, spec)
    }
  }
  visit(item.file)
  return {
    package: source.pkg.name,
    files: own,
    registryDependencies: [...others].sort(),
    dependencies: [...packages].sort(),
  }
}

/** Throws when a note names an item that the registry does not have. */
function checkNotes(notes, items) {
  for (const note of notes) {
    for (const name of note.items ?? []) {
      if (!Object.hasOwn(items, name))
        throw new Error(`A note names the item "${name}", which the registry does not have`)
    }
  }
}

/** Writes the files that an item uses, and the manifest, into `outDir`. */
function writeRegistry(outDir, { sources, items, manifest }) {
  rmSync(outDir, { recursive: true, force: true })
  for (const source of sources) {
    for (const file of source.files) {
      const copy = copyPath(source, file)
      if (!Object.values(items).some(item => item.files.includes(copy))) continue
      mkdirSync(dirname(join(outDir, 'files', copy)), { recursive: true })
      cpSync(join(source.srcDir, file), join(outDir, 'files', copy))
    }
  }
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

/** The config, the repo root and the version of a build, with the config file read and checked. */
function readBuildArgs({ configFile, config, root, outDir, version }) {
  if (configFile) {
    config = JSON.parse(readFileSync(configFile, 'utf8'))
    root = resolve(dirname(configFile), config.root ?? '../..')
    version ??= JSON.parse(readFileSync(join(dirname(configFile), 'package.json'), 'utf8')).version
  }
  for (const key of ['command', 'config', 'path', 'noun', 'sources']) {
    if (config[key] === undefined) throw new Error(`${CONFIG_FILE} has no "${key}"`)
  }
  return { config, root, outDir, version }
}

/**
 * Builds the registry. Give `configFile` (copy.config.json), or `config` and `root`. Writes into
 * `outDir` when it is given. Returns the manifest.
 */
export function buildRegistry(args) {
  const { config, root, outDir, version } = readBuildArgs(args)
  const workspace = workspacePackages(root)
  const ignore = new Set(config.ignore ?? [])
  const single = config.sources.length === 1

  /** A range for the app: a package of the repo gets ^ its version, not `workspace:`. */
  const range = (name, declared) =>
    workspace.has(name) && (declared === undefined || declared.startsWith('workspace:'))
      ? `^${workspace.get(name)}`
      : declared

  const sources = config.sources.map(source => loadSource(source, { root, single, range }))
  const { byName, byEntry } = indexItems(sources)

  const used = {}
  const items = {}
  for (const item of [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    items[item.name] = followItem(item, { byEntry, ignore, used })
  }
  checkNotes(config.notes ?? [], items)

  const manifest = {
    version,
    command: config.command,
    config: config.config,
    path: config.path,
    noun: config.noun,
    notes: config.notes ?? [],
    workspace: [...workspace.keys()].sort(),
    dependencies: Object.fromEntries(Object.entries(used).sort(([a], [b]) => a.localeCompare(b))),
    items,
  }
  if (outDir) writeRegistry(outDir, { sources, items, manifest })
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = buildRegistry({
    configFile: join(pkg, CONFIG_FILE),
    outDir: join(pkg, 'registry'),
  })
  const count = Object.keys(manifest.items).length
  console.log(`registry: ${count} ${manifest.noun}${count === 1 ? '' : 's'}`)
}

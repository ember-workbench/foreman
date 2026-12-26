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

/**
 * The specifiers of the `@import` rules of a style sheet: `@import 'x'` and `@import url(x)`. A
 * URL with a scheme or a host (`https://…`, `//…`) is not a file or a package, so it is not in
 * the result. A relative URL with no `./` (`url(a.css)`) gets one, because in CSS it is relative.
 */
export const cssImports = source => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '')
  return [
    ...code.matchAll(
      /(?:^|[;{}\s])@import\s+(?:url\(\s*(['"]?)([^'")\s]+)\1\s*\)|(['"])([^'"]+)\3)/g,
    ),
  ].flatMap(match => {
    const isUrl = match[2] !== undefined
    const spec = match[2] ?? match[4]
    if (/^[a-z][a-z\d+.-]*:/i.test(spec) || spec.startsWith('/')) return []
    // `url(x)` is always a relative URL. A string can name a package, as bundlers read it.
    return [isUrl && !spec.startsWith('.') ? `./${spec}` : spec]
  })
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
const STYLE = /\.css$/
const TEST = /(?:\.test|\.spec|-test)\.[^/]+$/

/** The tokens of a glob as a regular expression, and the tokens that are special inside braces. */
const WILDCARDS = new Map([
  ['**/', '(?:.*/)?'],
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
  ['{', '(?:'],
])
const IN_BRACES = new Map([
  ['}', ')'],
  [',', '|'],
])

/** A glob as a regular expression: `**` is any number of folders, `*` is part of one name. */
export function globPattern(glob) {
  let braces = 0
  const out = glob.replace(/\*\*\/?|[\s\S]/g, token => {
    const special = braces > 0 ? IN_BRACES.get(token) : undefined
    if (token === '{') braces++
    if (special === ')') braces--
    return special ?? WILDCARDS.get(token) ?? token.replace(/[.+^$()|[\]{}\\]/g, '\\$&')
  })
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

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

/** The globs of pnpm-workspace.yaml, without the ones that take a folder out. */
function workspaceGlobs(root) {
  const file = join(root, 'pnpm-workspace.yaml')
  if (!existsSync(file)) return ['packages/*']
  return [...readFileSync(file, 'utf8').matchAll(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*$/gm)]
    .map(match => match[1])
    .filter(glob => !glob.startsWith('!'))
}

/** The folders that a glob of the workspace names: `packages/*`, or one folder. */
function foldersOf(root, glob) {
  if (!glob.endsWith('/*')) return [join(root, glob)]
  const parent = join(root, glob.slice(0, -2))
  if (!existsSync(parent)) return []
  return readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(parent, entry.name))
}

/** The packages of the repo by name, with their versions, from pnpm-workspace.yaml. */
function workspacePackages(root) {
  const out = new Map()
  for (const glob of workspaceGlobs(root)) {
    for (const dir of foldersOf(root, glob)) {
      if (!existsSync(join(dir, 'package.json'))) continue
      const pkg = readJson(join(dir, 'package.json'))
      if (pkg.name) out.set(pkg.name, pkg.version)
    }
  }
  return out
}

/**
 * The packages that a copy of this package can install, with the range for the app: a package of
 * the repo gets ^ its version, not `workspace:`.
 */
function dependenciesOf(pkg, workspace) {
  const out = {}
  const declared = Object.entries({ ...pkg.peerDependencies, ...pkg.dependencies })
  for (const [name, range] of declared) {
    if (PROVIDED.has(name)) continue
    const own = workspace.has(name) && (range === undefined || range.startsWith('workspace:'))
    out[name] = own ? `^${workspace.get(name)}` : range
  }
  // The package itself, when a file of it imports one of its own entries.
  out[pkg.name] = `^${pkg.version}`
  return out
}

/**
 * The .d.ts files that declare an untyped package (`declare module 'js-quantities'`), by package.
 * An item that imports the package gets the file. A pattern (`declare module '*.css'`) is not
 * copied.
 */
function ambientModules(srcDir, files) {
  const out = new Map()
  for (const file of files.filter(f => f.endsWith('.d.ts'))) {
    const text = readFileSync(join(srcDir, file), 'utf8')
    for (const [, name] of text.matchAll(/declare\s+module\s+['"]([^'"*]+)['"]/g)) {
      if (!out.has(name)) out.set(name, file)
    }
  }
  return out
}

/** The items of a source as [name, entry file]: from its globs, then the ones that it names. */
function itemsOf(source, srcName, all) {
  const include = (source.include ?? []).map(globPattern)
  const exclude = (source.exclude ?? []).map(globPattern)
  const isEntry = file =>
    !(CODE.test(file) && TEST.test(file)) &&
    include.some(glob => glob.test(file)) &&
    !exclude.some(glob => glob.test(file))
  const items = all.filter(isEntry).map(file => [`${source.prefix ?? ''}${itemName(file)}`, file])
  for (const [name, file] of Object.entries(source.items ?? {})) {
    if (!all.includes(file)) {
      throw new Error(`${source.package}/${srcName}/${file} does not exist (item "${name}")`)
    }
    items.push([name, file])
  }
  return items
}

/** A source of copy.config.json, with its package, its files and its items. */
function readSource(source, { root, workspace, single }) {
  const dir = join(root, source.package)
  const pkg = readJson(join(dir, 'package.json'))
  const srcName = source.src ?? 'src'
  const srcDir = join(dir, srcName)
  const as = source.as ?? (single ? '' : basename(source.package))
  const dependencies = dependenciesOf(pkg, workspace)
  // A file with a test name can still be a module that a source file imports (a generated
  // `push-subscription-test.ts`), so imports resolve against it. It is never an item from a
  // glob, and it is copied only when an item imports it.
  const found = filesOf(srcDir)
  const all = found.filter(file => !file.endsWith('.d.ts'))
  const ambient = ambientModules(srcDir, found)
  const items = itemsOf(source, srcName, all)
  const files = new Set([...all, ...ambient.values()])
  return { ...source, pkg, srcName, srcDir, as, dependencies, files, ambient, items }
}

/** The path of a file in the copies. */
const copyPath = (source, file) => (source.as ? posix.join(source.as, file) : file)

/** Each item, by name and by the copy path of its entry file. */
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
  if (byName.size === 0) {
    throw new Error(`${CONFIG_FILE} gives no items: check "include" and "items"`)
  }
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
  if (!found) {
    throw new Error(`${source.package}: ${from} imports "${spec}", and no file has that name`)
  }
  return found
}

/** What a file of a source imports. A style sheet imports with `@import`. */
function importsOf(source, file) {
  const scan = CODE.test(file) ? imports : STYLE.test(file) ? cssImports : undefined
  return scan ? scan(readFileSync(join(source.srcDir, file), 'utf8')) : []
}

/** Whether an app has the module of an import without an install. */
const isProvided = (spec, name) => spec.startsWith('node:') || isBuiltin(spec) || PROVIDED.has(name)

/** Stops on an import of a package that a copy cannot install. */
function checkDeclared(source, file, spec) {
  const name = packageName(spec)
  if (source.dependencies[name] !== undefined || EMBER_MODULE.test(name)) return
  throw new Error(
    `${source.package}: ${file} imports "${spec}", which is not a dependency or a peer dependency of ${source.pkg.name}. Add it there, or to "ignore" in ${CONFIG_FILE}.`,
  )
}

/** The files, the other items and the npm packages of one item. */
function collectItem({ name, source, file: entry }, byEntry, ignore) {
  const files = []
  const others = new Set()
  const packages = new Set()

  /** The file that a relative import adds to this item. The file of another item adds the item. */
  const follow = (file, spec) => {
    const target = resolveImport(source, file, spec)
    const other = byEntry.get(copyPath(source, target))
    if (other === undefined) return target
    if (other !== name) others.add(other)
    return undefined
  }
  /** The .d.ts file that declares the package of an import. */
  const declaration = (file, spec) => {
    if (spec.startsWith('#')) {
      throw new Error(
        `${source.package}: ${file} imports "${spec}". A copy cannot use the "imports" field of package.json`,
      )
    }
    return source.ambient.get(spec) ?? source.ambient.get(packageName(spec))
  }
  const install = (file, spec) => {
    const dependency = packageName(spec)
    if (isProvided(spec, dependency) || ignore.has(dependency)) return
    checkDeclared(source, file, spec)
    if (source.dependencies[dependency] !== undefined) packages.add(dependency)
  }
  const visit = file => {
    const copy = copyPath(source, file)
    if (files.includes(copy)) return
    files.push(copy)
    for (const spec of importsOf(source, file)) {
      const isRelative = spec.startsWith('.')
      const next = isRelative ? follow(file, spec) : declaration(file, spec)
      if (next !== undefined) visit(next)
      if (!isRelative) install(file, spec)
    }
  }
  visit(entry)
  return { files, others, packages }
}

const sortedByKey = entries => entries.sort(([a], [b]) => a.localeCompare(b))

/** The items of the manifest, and the range of each npm package that they use. */
function collectItems({ byName, byEntry }, ignore) {
  const used = {}
  const items = {}
  for (const [name, item] of sortedByKey([...byName])) {
    const { source } = item
    const { files, others, packages } = collectItem(item, byEntry, ignore)
    for (const dependency of packages) used[dependency] = source.dependencies[dependency]
    items[name] = {
      package: source.pkg.name,
      files,
      registryDependencies: [...others].sort(),
      dependencies: [...packages].sort(),
    }
  }
  return { items, dependencies: Object.fromEntries(sortedByKey(Object.entries(used))) }
}

/** Stops on a note for an item that the registry does not have. */
function checkNotes(notes, items) {
  for (const note of notes) {
    for (const name of note.items ?? []) {
      if (!Object.hasOwn(items, name)) {
        throw new Error(`A note names the item "${name}", which the registry does not have`)
      }
    }
  }
}

/** Writes the files that the items name, and manifest.json, into a new `outDir`. */
function writeRegistry(outDir, sources, manifest) {
  rmSync(outDir, { recursive: true, force: true })
  const used = new Set(Object.values(manifest.items).flatMap(item => item.files))
  for (const source of sources) {
    for (const file of source.files) {
      const copy = copyPath(source, file)
      if (!used.has(copy)) continue
      mkdirSync(dirname(join(outDir, 'files', copy)), { recursive: true })
      cpSync(join(source.srcDir, file), join(outDir, 'files', copy))
    }
  }
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

/** Reads copy.config.json, and the version of the package next to it when there is none. */
function readConfig(configFile, version) {
  const folder = dirname(configFile)
  const config = readJson(configFile)
  return {
    config,
    root: resolve(folder, config.root ?? '../..'),
    version: version ?? readJson(join(folder, 'package.json')).version,
  }
}

function checkConfig(config) {
  for (const key of ['command', 'config', 'path', 'noun', 'sources']) {
    if (config[key] === undefined) throw new Error(`${CONFIG_FILE} has no "${key}"`)
  }
}

/** The sources of the config, with their packages, their files and their items. */
function readSources({ sources }, root, workspace) {
  const single = sources.length === 1
  return sources.map(source => readSource(source, { root, workspace, single }))
}

/**
 * Builds the registry. Give `configFile` (copy.config.json), or `config` and `root`. Writes into
 * `outDir` when it is given. Returns the manifest.
 */
export function buildRegistry({ configFile, config, root, outDir, version }) {
  if (configFile) ({ config, root, version } = readConfig(configFile, version))
  checkConfig(config)
  const workspace = workspacePackages(root)
  const ignore = new Set(config.ignore ?? [])
  const sources = readSources(config, root, workspace)
  const { items, dependencies } = collectItems(indexItems(sources), ignore)
  const notes = config.notes ?? []
  checkNotes(notes, items)
  const manifest = {
    version,
    command: config.command,
    config: config.config,
    path: config.path,
    noun: config.noun,
    notes,
    workspace: [...workspace.keys()].sort(),
    dependencies,
    items,
  }
  if (outDir) writeRegistry(outDir, sources, manifest)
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

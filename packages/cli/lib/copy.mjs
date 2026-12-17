// `add` and `list`: copy the source of this library into an app, as shadcn's `add` does, with
// its flags. Updating is `add` again: --dry-run, --diff and --view look before anything is
// written, and --overwrite takes the files of this version. The registry (lib/build-registry.mjs)
// says what each item is, and names the command, the record file and the default folder.
//
// This file is the same in each Ember Workbench library. Change the copy in each repo together.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REGISTRY = join(dirname(fileURLToPath(import.meta.url)), '../registry')
const SHOWN = 5 // --diff and --view without a path show this many files, as shadcn's do

const usage = ({ command, noun, config, path }) => `Usage: ${command} add [${noun}s...] [options]
       ${command} list
       ${command} --version

Options for add:
  -y, --yes            skip the confirmation prompt (changed files are kept)
  -o, --overwrite      overwrite existing files
  -c, --cwd <cwd>      the app's folder (default: the current folder)
  -a, --all            add every ${noun}
  -p, --path <path>    where the files go (default: ${config}'s path, or ${path})
  -s, --silent         mute output
      --dry-run        show what would change, and write nothing
      --diff [path]    show diffs: the first ${SHOWN} changed files, or that file (implies --dry-run)
      --view [path]    show this version's files: the first ${SHOWN}, or that one (implies --dry-run)
`

const FLAGS = {
  '-y': 'yes',
  '--yes': 'yes',
  '-o': 'overwrite',
  '--overwrite': 'overwrite',
  '-a': 'all',
  '--all': 'all',
  '-s': 'silent',
  '--silent': 'silent',
  '--dry-run': 'dryRun',
  '-h': 'help',
  '--help': 'help',
}
const VALUES = { '-c': 'cwd', '--cwd': 'cwd', '-p': 'path', '--path': 'path' }

/**
 * shadcn's flags. `--diff` and `--view` take an optional path: the next argument, when it is a
 * file name (it has a dot, which no item name has).
 */
function parse(argv) {
  const options = { names: [] }
  for (let i = 0; i < argv.length; i++) i = parseArgument(argv, i, options)
  return options
}

/** The index of the last argument that `--diff` or `--view` used: the path after it, if any. */
function parseOptionalPath(argv, i, options) {
  const next = argv[i + 1]
  const hasPath = next !== undefined && next.includes('.') && !next.startsWith('-')
  options[argv[i].slice(2)] = hasPath ? next : true
  return hasPath ? i + 1 : i
}

/** Reads the argument at `i` into `options`. Returns the index of the last argument it used. */
function parseArgument(argv, i, options) {
  const arg = argv[i]
  if (Object.hasOwn(FLAGS, arg)) options[FLAGS[arg]] = true
  else if (Object.hasOwn(VALUES, arg)) {
    if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`)
    options[VALUES[arg]] = argv[i + 1]
    return i + 1
  } else if (arg === '--diff' || arg === '--view') return parseOptionalPath(argv, i, options)
  else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`)
  else options.names.push(arg)
  return i
}

/** Levenshtein distance, for "did you mean". */
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1))
      previous = current
    }
  }
  return row[b.length]
}

/** `^1.2.3`, `~1.2.3` or `1.2.3` → [1, 2, 3]; anything else (workspace:, file:, a tag) → null. */
const baseVersion = range =>
  range
    .match(/^[\^~]?(\d+)\.(\d+)\.(\d+)$/)
    ?.slice(1)
    .map(Number)

const older = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}

/** The package manager the lockfile names, as shadcn picks it. */
function packageManager(cwd) {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun'
  return 'npm'
}

/**
 * How to run the install. Windows needs a shell to run `pnpm.cmd` and the like, and cmd.exe
 * treats a bare `^` as an escape, so `lucide@^0.474.0` would install exactly 0.474.0: quoted,
 * it stays a range.
 */
export function installCommand(pm, specs, platform = process.platform) {
  const windows = platform === 'win32'
  return {
    command: pm,
    args: [pm === 'npm' ? 'install' : 'add', ...(windows ? specs.map(spec => `"${spec}"`) : specs)],
    shell: windows,
  }
}

function defaultInstall(pm, specs, cwd) {
  const { command, args, shell } = installCommand(pm, specs)
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell })
  if (result.status !== 0) throw new Error(`${pm} could not install ${specs.join(' ')}`)
}

async function defaultConfirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} (y/N) `)).trim())
  } finally {
    rl.close()
  }
}

/** A file's text with LF endings and one final newline, so neither counts as a change. */
const normalize = text => text.replace(/\r\n/g, '\n').replace(/\n*$/, '\n')

/** What the record file keeps of a copy: the hash of the text the CLI wrote. */
const hash = text => createHash('sha256').update(normalize(text)).digest('hex')

const TYPESCRIPT = /\.(?:[cm]?ts|tsx|gts)$/

/** The lines of a text, with no empty last line. */
const linesOf = text => normalize(text).split('\n').slice(0, -1)

/** The length of the longest common tail of `a` from `i` and of `b` from `j`, for each pair. */
function lcsTable(a, b) {
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  return lcs
}

/** Every line as [' ' | '-' | '+', text, line in a, line in b]. */
function editScript(a, b) {
  const lcs = lcsTable(a, b)
  const lines = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) lines.push([' ', a[i], i++, j++])
    // Removals before additions, as diff(1) prints them.
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1]))
      lines.push(['-', a[i], i++, j])
    else lines.push(['+', b[j], i, j++])
  }
  return lines
}

/** The hunk that covers the changes from `changed[k]`, and the index of the next change. */
function hunkRange(changed, k, last) {
  const context = 3
  const start = Math.max(0, changed[k] - context)
  let end = changed[k]
  while (k < changed.length && changed[k] <= end + 2 * context) end = changed[k++]
  return { start, end: Math.min(last, end + context), next: k }
}

/** The text of one hunk: its header and its lines. */
function hunkText(hunk) {
  const aCount = hunk.filter(([op]) => op !== '+').length
  const bCount = hunk.filter(([op]) => op !== '-').length
  // An empty side starts at the line before it (`-0,0` for a new file), as diff(1) writes it.
  const aStart = hunk[0][2] + (aCount ? 1 : 0)
  const bStart = hunk[0][3] + (bCount ? 1 : 0)
  return (
    `@@ -${aStart},${aCount} +${bStart},${bCount} @@\n` +
    hunk.map(([op, text]) => `${op}${text}\n`).join('')
  )
}

/**
 * A unified diff of `yours` against `theirs`, with three lines of context, or '' when they are
 * the same. A plain LCS over lines: source files are a few hundred lines at most.
 */
export function unifiedDiff(name, yours, theirs, label = 'new') {
  if (normalize(yours) === normalize(theirs)) return ''
  const lines = editScript(yours === '' ? [] : linesOf(yours), linesOf(theirs))
  const changed = lines.flatMap(([op], k) => (op === ' ' ? [] : [k]))
  let out = `--- ${name} (yours)\n+++ ${name} (${label})\n`
  for (let k = 0; k < changed.length;) {
    const { start, end, next } = hunkRange(changed, k, lines.length - 1)
    out += hunkText(lines.slice(start, end + 1))
    k = next
  }
  return out
}

/** The registry's manifest, or an error that says how to build it. */
function readManifest(registryDir) {
  const file = join(registryDir, 'manifest.json')
  if (!existsSync(file)) {
    throw new Error(
      `The registry is not built (${file}). Run the "build" script of the CLI package.`,
    )
  }
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** The terminal, the prompt and the installer, with the real ones as the defaults. */
function ioOf(io) {
  const {
    registryDir = REGISTRY,
    isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdout = text => process.stdout.write(text),
    stderr = text => process.stderr.write(text),
    confirm = defaultConfirm,
    install = defaultInstall,
  } = io
  return { registryDir, isTTY, stdout, stderr, confirm, install, cwd: io.cwd }
}

/** The exit code of `help` and `--version`, or null when the command is neither. */
function answerInfo(command, manifest, env) {
  if (['--help', '-h', 'help'].includes(command)) {
    env.stdout(usage(manifest))
    return 0
  }
  if (['--version', '-v'].includes(command)) {
    env.stdout(`${manifest.version}\n`)
    return 0
  }
  return null
}

/** The exit code of a request that adds nothing (help, `list`, a wrong command), or null. */
function answerWithoutAdd(command, options, manifest, env) {
  const USAGE = usage(manifest)
  if (!command || options.help) {
    env.stdout(USAGE)
    return command ? 0 : 1
  }
  if (command === 'list') {
    env.stdout(`${Object.keys(manifest.items).join('\n')}\n`)
    return 0
  }
  if (command !== 'add') {
    env.stderr(`Unknown command "${command}".\n\n${USAGE}`)
    return 1
  }
  return null
}

/** The exit code when the names that `add` got are wrong, or null. */
function checkNames(options, manifest, env) {
  const { noun } = manifest
  const names = Object.keys(manifest.items)
  if (!options.all && options.names.length === 0) {
    env.stderr(`Name a ${noun} to add, or pass --all.\n\n${usage(manifest)}`)
    return 1
  }
  for (const name of options.names) {
    if (Object.hasOwn(manifest.items, name)) continue
    const near = names.filter(n => distance(n, name) <= 2 || n.includes(name)).slice(0, 5)
    env.stderr(
      `Unknown ${noun} "${name}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''}\n`,
    )
    env.stderr(`Run \`${manifest.command} list\` to see them all.\n`)
    return 1
  }
  return null
}

/** The items asked for and every item they import, in a stable order. */
function wantedItems(options, manifest) {
  const wanted = new Set()
  const visit = name => {
    if (wanted.has(name)) return
    wanted.add(name)
    manifest.items[name].registryDependencies.forEach(visit)
  }
  ;(options.all ? Object.keys(manifest.items) : options.names).forEach(visit)
  return wanted
}

/** The record file of the app, the folder of the copies and what the record keeps. */
function readConfig(options, manifest, cwd, env) {
  const configFile = join(cwd, manifest.config)
  const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : null
  if (config && options.path && posix.normalize(options.path) !== posix.normalize(config.path)) {
    env.stderr(
      `${manifest.config} keeps the copies in ${config.path}. To move them, move the files and edit its "path".\n`,
    )
    return { code: 1 }
  }
  const path = options.path ?? config?.path ?? manifest.path
  if (isAbsolute(path) || relative(cwd, resolve(cwd, path)).startsWith('..')) {
    env.stderr(`The copies' path must be inside the app, relative to it: "${path}" isn't.\n`)
    return { code: 1 }
  }
  return { configFile, config, path, recorded: config?.files ?? {} }
}

/**
 * `update`: the copy is what an earlier add wrote, untouched. `overwrite`: it was edited.
 */
function statusOf(file, yours, theirs, recorded) {
  if (yours === null) return 'create'
  if (normalize(yours) === normalize(theirs)) return 'unchanged'
  return recorded[file] === hash(yours) ? 'update' : 'overwrite'
}

/** Each file that the items need, with the text of this version, the text in the app and the status. */
function filesToCopy(items, manifest, place) {
  const { cwd, path, recorded, registryDir } = place
  return [...new Set(items.flatMap(name => manifest.items[name].files))].map(file => {
    const target = join(cwd, path, file)
    const theirs = readFileSync(join(registryDir, 'files', file), 'utf8')
    const yours = existsSync(target) ? readFileSync(target, 'utf8') : null
    const status = statusOf(file, yours, theirs, recorded)
    return { file, shown: posix.join(path, file), target, theirs, yours, status }
  })
}

/** The package.json of the app, or an empty one. */
function readApp(cwd) {
  const file = join(cwd, 'package.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}

/** The package specs to install, as `name@range`, or [] when the app has the package. */
function specOf(name, manifest, declared) {
  const range = manifest.dependencies[name]
  const have = declared[name]
  if (have === undefined) return [`${name}@${range}`]
  const ours = baseVersion(range)
  const theirs = baseVersion(have)
  const workspace = new Set(manifest.workspace ?? [])
  return workspace.has(name) && ours && theirs && older(theirs, ours) ? [`${name}@${range}`] : []
}

/** The npm packages to install: the missing ones, and a package of this repo when the app's range is older. */
function packagesToInstall(items, manifest, declared) {
  const needed = new Set(items.flatMap(name => manifest.items[name].dependencies))
  return [...needed].sort().flatMap(name => specOf(name, manifest, declared))
}

/** A path picks one file, by its path or its name, as shadcn's `--diff button.tsx` does. */
function pickFiles(files, arg) {
  if (arg === true) return files
  const want = arg.replace(/\\/g, '/').replace(/^\.\//, '')
  return files.filter(f => f.file === want || f.shown === want || basename(f.file) === want)
}

/** The exit code when `--diff` or `--view` names a file that this does not add, or null. */
function checkPicked(options, files, env) {
  for (const arg of [options.diff, options.view]) {
    if (arg && arg !== true && pickFiles(files, arg).length === 0) {
      env.stderr(
        `${arg} isn't one of the files this adds:\n${files.map(f => `  ${f.shown}\n`).join('')}`,
      )
      return 1
    }
  }
  return null
}

function showView(options, files, log) {
  const chosen = pickFiles(files, options.view)
  for (const f of chosen.slice(0, SHOWN)) log(`// ${f.shown}\n${f.theirs}\n`)
  if (options.view === true && chosen.length > SHOWN)
    log(`… and ${chosen.length - SHOWN} more files.\n`)
}

function showDiff(options, files, version, log) {
  const chosen = pickFiles(files, options.diff).filter(f => f.status !== 'unchanged')
  for (const f of chosen.slice(0, options.diff === true ? SHOWN : chosen.length)) {
    log(unifiedDiff(f.shown, f.yours ?? '', f.theirs, version))
  }
  if (options.diff === true && chosen.length > SHOWN) {
    log(`… and ${chosen.length - SHOWN} more changed files. Name one: --diff <file>.\n`)
  }
  if (chosen.length === 0) log('No changes.\n')
}

function showPreview(plan, log) {
  const { manifest, items, files, config, specs } = plan
  log(`${manifest.command} ${manifest.version}: add ${items.join(', ')}\n\n`)
  for (const f of files) log(`  ${f.status.padEnd(9)}  ${f.shown}\n`)
  if (!config) log(`  ${'create'.padEnd(9)}  ${manifest.config}\n`)
  log(specs.length ? `\nWould install: ${specs.join(' ')}\n` : '\nNo npm packages to install.\n')
}

/** Shows what --view, --diff and --dry-run ask for, and returns true when one of them did. */
function preview(options, plan, log) {
  if (options.view) showView(options, plan.files, log)
  else if (options.diff) showDiff(options, plan.files, plan.manifest.version, log)
  else if (options.dryRun) showPreview(plan, log)
  else return false
  return true
}

/** Whether the user lets `add` replace a file that they edited. */
async function mayOverwrite(f, options, env) {
  if (options.overwrite) return true
  return (
    env.isTTY &&
    !options.yes &&
    (await env.confirm(`${f.shown} already exists and differs. Overwrite it?`))
  )
}

async function writeFiles(files, options, env) {
  const written = []
  const skipped = []
  for (const f of files) {
    if (f.status === 'unchanged') continue
    if (f.status === 'overwrite' && !(await mayOverwrite(f, options, env))) {
      skipped.push(f)
      continue
    }
    mkdirSync(dirname(f.target), { recursive: true })
    writeFileSync(f.target, f.theirs)
    written.push(f)
  }
  return { written, skipped }
}

/** A skipped file keeps its old record, so it still counts as edited next time. */
function writeRecord(plan, written) {
  const record = { ...plan.recorded }
  for (const f of plan.files)
    if (f.status === 'unchanged' || written.includes(f)) record[f.file] = hash(f.theirs)
  const sorted = Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(plan.configFile, `${JSON.stringify({ path: plan.path, files: sorted }, null, 2)}\n`)
}

function reportWritten(written, skipped, log) {
  for (const f of written) log(`${f.status === 'create' ? 'Created' : 'Updated'} ${f.shown}\n`)
  if (skipped.length) {
    log(
      `\nSkipped ${skipped.length} changed file${skipped.length === 1 ? '' : 's'} (yours are kept):\n`,
    )
    for (const f of skipped) log(`  ${f.shown}\n`)
    log('Compare with --diff <file>, then take this version with --overwrite.\n')
  }
  if (written.length === 0 && skipped.length === 0) log('Everything is up to date.\n')
}

/** The notes of the manifest that apply, and the TypeScript note. */
function reportNotes(plan, declared, log) {
  for (const note of plan.manifest.notes ?? []) {
    if (note.unless !== undefined && declared[note.unless]) continue
    if (note.items !== undefined && !note.items.some(name => plan.wanted.has(name))) continue
    log(`\n${note.text}\n`)
  }
  if (!declared.typescript && plan.files.some(f => TYPESCRIPT.test(f.file))) {
    log(
      '\nThe copies are TypeScript. Your app needs TypeScript to build them. An Ember app also ' +
        'needs @babel/plugin-transform-typescript in its Babel config.\n',
    )
  }
}

/** What an `add` does: the items, the files, the packages and where the record is. Or an exit code. */
function planAdd(options, manifest, env, cwd) {
  const place = readConfig(options, manifest, cwd, env)
  if (place.code) return place
  const wanted = wantedItems(options, manifest)
  const items = [...wanted]
  const files = filesToCopy(items, manifest, {
    cwd,
    path: place.path,
    recorded: place.recorded,
    registryDir: env.registryDir,
  })
  const app = readApp(cwd)
  const declared = { ...app.devDependencies, ...app.dependencies }
  const specs = packagesToInstall(items, manifest, declared)
  return { ...place, manifest, wanted, items, files, specs, declared }
}

/** Writes the files, the record and the report of an `add`, and installs the packages. */
async function applyAdd(options, plan, env, cwd) {
  const log = options.silent ? () => {} : env.stdout
  const { written, skipped } = await writeFiles(plan.files, options, env)
  writeRecord(plan, written)
  reportWritten(written, skipped, log)
  if (plan.specs.length) {
    const pm = packageManager(cwd)
    log(`\nInstalling ${plan.specs.join(' ')} with ${pm}…\n`)
    env.install(pm, plan.specs, cwd)
  }
  reportNotes(plan, plan.declared, log)
}

/** The options of the command line, or null after the error and the usage went to stderr. */
function parseOrReport(rest, manifest, env) {
  try {
    return parse(rest)
  } catch (error) {
    env.stderr(`${error.message}\n\n${usage(manifest)}`)
    return null
  }
}

/** The options of an `add`, or the exit code `{ code }` of a request that does not add. */
function readRequest(command, rest, manifest, env) {
  const info = answerInfo(command, manifest, env)
  if (info !== null) return { code: info }
  const options = parseOrReport(rest, manifest, env)
  if (options === null) return { code: 1 }
  const early = answerWithoutAdd(command, options, manifest, env)
  if (early !== null) return { code: early }
  const invalid = checkNames(options, manifest, env)
  return invalid === null ? { options } : { code: invalid }
}

/**
 * Runs the CLI. Everything it touches outside the app's folder comes in through `io`, so the
 * tests can drive it: where the registry is, the terminal, the prompt and the installer.
 * Resolves to the exit code.
 */
export async function run(argv, io = {}) {
  const env = ioOf(io)
  const [command, ...rest] = argv
  const manifest = readManifest(env.registryDir)
  const request = readRequest(command, rest, manifest, env)
  if (request.code !== undefined) return request.code
  const { options } = request

  const cwd = resolve(env.cwd ?? process.cwd(), options.cwd ?? '.')
  const plan = planAdd(options, manifest, env, cwd)
  if (plan.code) return plan.code
  const unpicked = checkPicked(options, plan.files, env)
  if (unpicked !== null) return unpicked
  if (preview(options, plan, options.silent ? () => {} : env.stdout)) return 0
  await applyAdd(options, plan, env, cwd)
  return 0
}

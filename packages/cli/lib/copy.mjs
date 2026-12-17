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
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (Object.hasOwn(FLAGS, arg)) options[FLAGS[arg]] = true
    else if (Object.hasOwn(VALUES, arg)) {
      if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`)
      options[VALUES[arg]] = argv[++i]
    } else if (arg === '--diff' || arg === '--view') {
      const next = argv[i + 1]
      options[arg.slice(2)] =
        next !== undefined && next.includes('.') && !next.startsWith('-') ? argv[++i] : true
    } else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`)
    else options.names.push(arg)
  }
  return options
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

/**
 * A unified diff of `yours` against `theirs`, with three lines of context, or '' when they are
 * the same. A plain LCS over lines: source files are a few hundred lines at most.
 */
export function unifiedDiff(name, yours, theirs, label = 'new') {
  if (normalize(yours) === normalize(theirs)) return ''
  const a = yours === '' ? [] : normalize(yours).split('\n').slice(0, -1)
  const b = normalize(theirs).split('\n').slice(0, -1)
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])

  // Every line as [' ' | '-' | '+', text, line in a, line in b].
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

  const context = 3
  const changed = lines.flatMap(([op], k) => (op === ' ' ? [] : [k]))
  let out = `--- ${name} (yours)\n+++ ${name} (${label})\n`
  for (let k = 0; k < changed.length;) {
    const start = Math.max(0, changed[k] - context)
    let end = changed[k]
    while (k < changed.length && changed[k] <= end + 2 * context) end = changed[k++]
    end = Math.min(lines.length - 1, end + context)
    const hunk = lines.slice(start, end + 1)
    const aCount = hunk.filter(([op]) => op !== '+').length
    const bCount = hunk.filter(([op]) => op !== '-').length
    // An empty side starts at the line before it (`-0,0` for a new file), as diff(1) writes it.
    const aStart = hunk[0][2] + (aCount ? 1 : 0)
    const bStart = hunk[0][3] + (bCount ? 1 : 0)
    out += `@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`
    out += hunk.map(([op, text]) => `${op}${text}\n`).join('')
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

/**
 * Runs the CLI. Everything it touches outside the app's folder comes in through `io`, so the
 * tests can drive it: where the registry is, the terminal, the prompt and the installer.
 * Resolves to the exit code.
 */
export async function run(argv, io = {}) {
  const {
    registryDir = REGISTRY,
    isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdout = text => process.stdout.write(text),
    stderr = text => process.stderr.write(text),
    confirm = defaultConfirm,
    install = defaultInstall,
  } = io
  const [command, ...rest] = argv
  const manifest = readManifest(registryDir)
  const { noun } = manifest
  const USAGE = usage(manifest)
  if (['--help', '-h', 'help'].includes(command)) {
    stdout(USAGE)
    return 0
  }
  if (['--version', '-v'].includes(command)) {
    stdout(`${manifest.version}\n`)
    return 0
  }

  let options
  try {
    options = parse(rest)
  } catch (error) {
    stderr(`${error.message}\n\n${USAGE}`)
    return 1
  }
  if (!command || options.help) {
    stdout(USAGE)
    return command ? 0 : 1
  }

  const names = Object.keys(manifest.items)

  if (command === 'list') {
    stdout(`${names.join('\n')}\n`)
    return 0
  }
  if (command !== 'add') {
    stderr(`Unknown command "${command}".\n\n${USAGE}`)
    return 1
  }

  const log = options.silent ? () => {} : stdout
  const cwd = resolve(io.cwd ?? process.cwd(), options.cwd ?? '.')
  const preview = options.dryRun || options.diff || options.view

  if (!options.all && options.names.length === 0) {
    stderr(`Name a ${noun} to add, or pass --all.\n\n${USAGE}`)
    return 1
  }
  for (const name of options.names) {
    if (Object.hasOwn(manifest.items, name)) continue
    const near = names.filter(n => distance(n, name) <= 2 || n.includes(name)).slice(0, 5)
    stderr(`Unknown ${noun} "${name}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''}\n`)
    stderr(`Run \`${manifest.command} list\` to see them all.\n`)
    return 1
  }

  // The items asked for and every item they import, in a stable order.
  const wanted = new Set()
  const visit = name => {
    if (wanted.has(name)) return
    wanted.add(name)
    manifest.items[name].registryDependencies.forEach(visit)
  }
  ;(options.all ? names : options.names).forEach(visit)
  const items = [...wanted]

  const configFile = join(cwd, manifest.config)
  const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : null
  if (config && options.path && posix.normalize(options.path) !== posix.normalize(config.path)) {
    stderr(
      `${manifest.config} keeps the copies in ${config.path}. To move them, move the files and edit its "path".\n`,
    )
    return 1
  }
  const path = options.path ?? config?.path ?? manifest.path
  const recorded = config?.files ?? {}
  if (isAbsolute(path) || relative(cwd, resolve(cwd, path)).startsWith('..')) {
    stderr(`The copies' path must be inside the app, relative to it: "${path}" isn't.\n`)
    return 1
  }

  const files = [...new Set(items.flatMap(name => manifest.items[name].files))].map(file => {
    const target = join(cwd, path, file)
    const theirs = readFileSync(join(registryDir, 'files', file), 'utf8')
    const yours = existsSync(target) ? readFileSync(target, 'utf8') : null
    // `update`: the copy is what an earlier add wrote, untouched. `overwrite`: it was edited.
    const status =
      yours === null
        ? 'create'
        : normalize(yours) === normalize(theirs)
          ? 'unchanged'
          : recorded[file] === hash(yours)
            ? 'update'
            : 'overwrite'
    return { file, shown: posix.join(path, file), target, theirs, yours, status }
  })

  // npm packages: the missing ones, and a package of this repo when the app's range is older.
  const app = existsSync(join(cwd, 'package.json'))
    ? JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    : {}
  const declared = { ...app.devDependencies, ...app.dependencies }
  const workspace = new Set(manifest.workspace ?? [])
  const needed = new Set(items.flatMap(name => manifest.items[name].dependencies))
  const specs = [...needed].sort().flatMap(name => {
    const range = manifest.dependencies[name]
    const have = declared[name]
    if (have === undefined) return [`${name}@${range}`]
    const ours = baseVersion(range)
    const theirs = baseVersion(have)
    return workspace.has(name) && ours && theirs && older(theirs, ours) ? [`${name}@${range}`] : []
  })

  // A path picks one file, by its path or its name, as shadcn's `--diff button.tsx` does.
  const picked = arg => {
    if (arg === true) return files
    const want = arg.replace(/\\/g, '/').replace(/^\.\//, '')
    return files.filter(f => f.file === want || f.shown === want || basename(f.file) === want)
  }
  for (const arg of [options.diff, options.view]) {
    if (arg && arg !== true && picked(arg).length === 0) {
      stderr(
        `${arg} isn't one of the files this adds:\n${files.map(f => `  ${f.shown}\n`).join('')}`,
      )
      return 1
    }
  }

  if (options.view) {
    const chosen = picked(options.view)
    for (const f of chosen.slice(0, SHOWN)) log(`// ${f.shown}\n${f.theirs}\n`)
    if (options.view === true && chosen.length > SHOWN)
      log(`… and ${chosen.length - SHOWN} more files.\n`)
    return 0
  }
  if (options.diff) {
    const chosen = picked(options.diff).filter(f => f.status !== 'unchanged')
    for (const f of chosen.slice(0, options.diff === true ? SHOWN : chosen.length)) {
      log(unifiedDiff(f.shown, f.yours ?? '', f.theirs, manifest.version))
    }
    if (options.diff === true && chosen.length > SHOWN) {
      log(`… and ${chosen.length - SHOWN} more changed files. Name one: --diff <file>.\n`)
    }
    if (chosen.length === 0) log('No changes.\n')
    return 0
  }
  if (preview) {
    log(`${manifest.command} ${manifest.version}: add ${items.join(', ')}\n\n`)
    for (const f of files) log(`  ${f.status.padEnd(9)}  ${f.shown}\n`)
    if (!config) log(`  ${'create'.padEnd(9)}  ${manifest.config}\n`)
    log(specs.length ? `\nWould install: ${specs.join(' ')}\n` : '\nNo npm packages to install.\n')
    return 0
  }

  const written = []
  const skipped = []
  for (const f of files) {
    if (f.status === 'unchanged') continue
    if (f.status === 'overwrite' && !options.overwrite) {
      const yes =
        isTTY &&
        !options.yes &&
        (await confirm(`${f.shown} already exists and differs. Overwrite it?`))
      if (!yes) {
        skipped.push(f)
        continue
      }
    }
    mkdirSync(dirname(f.target), { recursive: true })
    writeFileSync(f.target, f.theirs)
    written.push(f)
  }
  // A skipped file keeps its old record, so it still counts as edited next time.
  const record = { ...recorded }
  for (const f of files)
    if (f.status === 'unchanged' || written.includes(f)) record[f.file] = hash(f.theirs)
  const sorted = Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(configFile, `${JSON.stringify({ path, files: sorted }, null, 2)}\n`)

  for (const f of written) log(`${f.status === 'create' ? 'Created' : 'Updated'} ${f.shown}\n`)
  if (skipped.length) {
    log(
      `\nSkipped ${skipped.length} changed file${skipped.length === 1 ? '' : 's'} (yours are kept):\n`,
    )
    for (const f of skipped) log(`  ${f.shown}\n`)
    log('Compare with --diff <file>, then take this version with --overwrite.\n')
  }
  if (written.length === 0 && skipped.length === 0) log('Everything is up to date.\n')

  if (specs.length) {
    const pm = packageManager(cwd)
    log(`\nInstalling ${specs.join(' ')} with ${pm}…\n`)
    install(pm, specs, cwd)
  }
  for (const note of manifest.notes ?? []) {
    if (note.unless !== undefined && declared[note.unless]) continue
    if (note.items !== undefined && !note.items.some(name => wanted.has(name))) continue
    log(`\n${note.text}\n`)
  }
  if (!declared.typescript && files.some(f => TYPESCRIPT.test(f.file))) {
    log(
      '\nThe copies are TypeScript. Your app needs TypeScript to build them. An Ember app also ' +
        'needs @babel/plugin-transform-typescript in its Babel config.\n',
    )
  }
  return 0
}

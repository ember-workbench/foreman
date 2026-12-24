// `foreman apply -f foreman.config.(ts|js|mjs|json|yaml)`: registers many resources from one
// file. A resource is the same resource when it has the same kind and name. Apply creates a
// resource that is not there, updates one that is different, and does not touch one that is the
// same, so a second run changes nothing.
import { dirname, extname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import type { Command } from 'commander'
import type { ApiRecord, ApiRelationship, ForemanApi } from './api'
import { isObject } from './api'
import { expandEntry, messageOf, readDataFile, writeOf } from './entries'
import type { Entry, ResourceWrite } from './entries'
import { CliError } from './io'
import type { Context, ServerSettings } from './io'
import { KINDS } from './kinds'
import type { Kind } from './kinds'

/**
 * A config file of `apply`. Each list has entries of one kind: the attributes of the resource,
 * each relationship as a name or an id, and `file` to read the fields from a file (a `SKILL.md`
 * file, a livery file, or JSON or YAML).
 */
export interface ForemanConfig {
  providers?: Entry[]
  tools?: Entry[]
  rules?: Entry[]
  liveries?: Entry[]
  skills?: Entry[]
  mcpServers?: Entry[]
  hooks?: Entry[]
  agents?: Entry[]
}

/** Gives the config as it is. It helps an editor check a `foreman.config.ts` file. */
export function defineConfig(config: ForemanConfig): ForemanConfig {
  return config
}

export type ApplyAction = 'created' | 'updated' | 'unchanged'

export interface ApplyChange {
  action: ApplyAction
  kind: Kind
  name: string
  id: string
}

/** The value that a config module exports: its default export, or what the default gives. */
async function loadConfigModule(context: Context, path: string): Promise<unknown> {
  let loaded: unknown
  try {
    loaded = await context.importModule(pathToFileURL(path).href)
  } catch (error) {
    const extension = extname(path).toLowerCase()
    const hint =
      extension === '.ts' || extension === '.mts'
        ? ' A .ts file needs Node 22.18 or later. Or use a .js, .json or .yaml file.'
        : ''
    throw new CliError(`The CLI cannot load ${path}: ${messageOf(error)}${hint}`)
  }
  const value = isObject(loaded) && 'default' in loaded ? loaded['default'] : loaded
  return typeof value === 'function' ? await value() : value
}

/** Loads a config file: a module with a default export (an object or a function), or data. */
export async function loadConfig(context: Context, path: string): Promise<ForemanConfig> {
  const extension = extname(path).toLowerCase()
  if (['.ts', '.mts', '.js', '.mjs'].includes(extension))
    return checkConfig(await loadConfigModule(context, path))
  if (['.json', '.yaml', '.yml'].includes(extension)) return checkConfig(await readDataFile(path))
  throw new CliError(`The config file must be .ts, .js, .mjs, .json, .yaml or .yml: ${path}`)
}

/** Checks the shape of a config: only known keys, each a list of objects. */
export function checkConfig(value: unknown): ForemanConfig {
  if (!isObject(value)) throw new CliError('The config must be an object.')
  const config: ForemanConfig = {}
  for (const [key, list] of Object.entries(value)) {
    const kind = KINDS.find(candidate => candidate.configKey === key)
    if (kind === undefined)
      throw new CliError(
        `The config has an unknown key ${key}. The keys are ${KINDS.map(item => item.configKey).join(', ')}.`,
      )
    if (!Array.isArray(list) || !list.every(isObject))
      throw new CliError(`The ${key} of the config must be a list of objects.`)
    config[keyOf(kind)] = list
  }
  return config
}

const CONFIG_KEYS: ReadonlySet<string> = new Set<keyof ForemanConfig>([
  'providers',
  'tools',
  'rules',
  'liveries',
  'skills',
  'mcpServers',
  'hooks',
  'agents',
])

const isConfigKey = (key: string): key is keyof ForemanConfig => CONFIG_KEYS.has(key)

const keyOf = (kind: Kind): keyof ForemanConfig => {
  const key = kind.configKey
  if (isConfigKey(key)) return key
  throw new Error(`No config key for ${key}`)
}

/** The ids of a relationship, in a form to compare. */
function idsOf(relationship: ApiRelationship | undefined): string[] | string | null {
  const data = relationship?.data ?? null
  if (data === null) return null
  return Array.isArray(data) ? data.map(ref => ref.id).sort() : data.id
}

/** True when the record already has each value of the write. */
export function sameAsRecord(record: ApiRecord, write: ResourceWrite): boolean {
  for (const [key, value] of Object.entries(write.attributes))
    if (!isDeepStrictEqual(record.attributes[key] ?? null, value)) return false
  for (const [key, relationship] of Object.entries(write.relationships))
    if (!isDeepStrictEqual(idsOf(record.relationships?.[key]), idsOf(relationship))) return false
  return true
}

/** The entries of a config by kind, with each `file` read. It fails on two names in one kind. */
async function expandedEntries(config: ForemanConfig, base: string): Promise<Map<Kind, Entry[]>> {
  const entries = new Map<Kind, Entry[]>()
  for (const kind of KINDS)
    entries.set(kind, await expandKind(kind, config[keyOf(kind)] ?? [], base))
  return entries
}

async function expandKind(kind: Kind, entries: readonly Entry[], base: string): Promise<Entry[]> {
  const expanded: Entry[] = []
  const names = new Set<unknown>()
  for (const entry of entries) {
    const full = await expandEntry(kind, entry, base)
    const name = full['name']
    if (typeof name === 'string' && names.has(name))
      throw new CliError(`The config has two ${kind.plural} with the name ${name}.`)
    names.add(name)
    expanded.push(full)
  }
  return expanded
}

/** Creates, updates or leaves one resource, and tells what it did. */
async function applyEntry(
  api: ForemanApi,
  item: { kind: Kind; entry: Entry; existing: ApiRecord[] },
): Promise<ApplyChange> {
  const { kind, entry, existing } = item
  const write = await writeOf(api, kind, entry)
  const record = existing.find(item => item.attributes['name'] === write.name)
  const relationships =
    Object.keys(write.relationships).length === 0 ? undefined : write.relationships
  if (record === undefined) {
    const created = await api.create(kind.type, write.attributes, relationships)
    return { action: 'created', kind, name: write.name, id: created.id }
  }
  if (sameAsRecord(record, write))
    return { action: 'unchanged', kind, name: write.name, id: record.id }
  await api.update(kind.type, record.id, write.attributes, relationships)
  return { action: 'updated', kind, name: write.name, id: record.id }
}

/**
 * Applies a config. The kinds go in the order of KINDS, so a relationship can name a resource
 * that an earlier kind of the same config makes.
 */
export async function applyConfig(
  api: ForemanApi,
  config: ForemanConfig,
  base: string,
  onChange: (change: ApplyChange) => void = () => {},
): Promise<ApplyChange[]> {
  const entries = await expandedEntries(config, base)
  const changes: ApplyChange[] = []
  for (const kind of KINDS) {
    const list = entries.get(kind) ?? []
    if (list.length === 0) continue
    const existing = await api.list(kind.type)
    for (const entry of list) {
      const change = await applyEntry(api, { kind, entry, existing })
      changes.push(change)
      onChange(change)
    }
  }
  return changes
}

/** Adds `apply` to the program. */
export function applyCommand(context: Context, program: Command): void {
  program
    .command('apply')
    .description(
      'Register many resources from one config file. A second run with the same file changes nothing.',
    )
    .requiredOption(
      '-f, --file <path>',
      'The config file: foreman.config.ts, .js, .mjs, .json, .yaml or .yml.',
    )
    .action(async (options: { file: string }, cmd: Command) => {
      const flags: ServerSettings = cmd.optsWithGlobals()
      const path = context.path(options.file)
      const config = await loadConfig(context, path)
      const changes = await applyConfig(context.api(flags), config, dirname(path), change =>
        context.out(`${change.action} ${change.kind.noun} ${change.name}\n`),
      )
      const count = (action: ApplyAction) =>
        changes.filter(change => change.action === action).length
      context.out(
        `${count('created')} created, ${count('updated')} updated, ${count('unchanged')} unchanged.\n`,
      )
    })
}

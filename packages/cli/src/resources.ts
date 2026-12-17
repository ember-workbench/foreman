// The resource commands: `foreman <kind> add|list|show|remove` for each registry kind.
import { Option } from 'commander'
import type { Command } from 'commander'
import { stringify as toYaml } from 'yaml'
import type { JsonValue } from '@foreman-ts/protocol'
import type { ApiRecord } from './api'
import { expandEntry, loadEntryFile, readDataFile, readText, writeOf } from './entries'
import type { Entry } from './entries'
import { CliError } from './io'
import type { Context, ServerSettings } from './io'
import { attributeSpecs, kebab, relationshipSpecs } from './kinds'
import type { AttributeSpec, Kind, RelationshipSpec } from './kinds'

const collect = (value: string, previous: string[] | undefined) => [...(previous ?? []), value]

/** What an option builder needs: the flag, the words about the attribute, and its spec. */
interface OptionPlan {
  flag: string
  about: string
  spec: AttributeSpec
}

const OPTION_BUILDERS: Record<AttributeSpec['value']['shape'], (plan: OptionPlan) => Option[]> = {
  string: ({ flag, about, spec }) => {
    const option = new Option(
      `--${flag} <value>`,
      `Set ${about}. "@<path>" reads the value from a file.`,
    )
    const choices = spec.value.shape === 'string' ? spec.value.choices : undefined
    return [choices === undefined ? option : option.choices(choices)]
  },
  boolean: ({ flag, about }) => [
    new Option(`--${flag}`, `Set ${about} to true.`),
    new Option(`--no-${flag}`, `Set ${about} to false.`),
  ],
  strings: ({ flag, about }) => [
    new Option(`--${flag} <value>`, `Add a value to ${about}. Use it again for more.`).argParser(
      collect,
    ),
  ],
  objects: ({ flag, about }) => [
    new Option(
      `--${flag} <json>`,
      `Add a JSON value to ${about}. Use it again for more. "@<path>" reads a JSON or YAML file.`,
    ).argParser(collect),
  ],
  json: ({ flag, about }) => [
    new Option(`--${flag} <json>`, `Set ${about} as JSON. "@<path>" reads a JSON or YAML file.`),
  ],
}

/** The options of `add` for one attribute. */
function attributeOptions(kind: Kind, spec: AttributeSpec): Option[] {
  const flag = kebab(spec.name)
  const about = `the ${spec.name} of the ${kind.noun}`
  return OPTION_BUILDERS[spec.value.shape]({ flag, about, spec })
}

/** A JSON value of a flag: JSON text, or `@<path>` of a JSON or YAML file. */
async function jsonFlag(context: Context, flag: string, text: string): Promise<unknown> {
  if (text.startsWith('@')) return readDataFile(context.path(text.slice(1)))
  try {
    return JSON.parse(text)
  } catch {
    throw new CliError(`The value of --${flag} is not valid JSON.`)
  }
}

/** The items of a repeated JSON flag. A flag that holds a JSON array adds each item of it. */
async function objectsOfFlag(context: Context, flag: string, value: unknown[]): Promise<unknown[]> {
  const items: unknown[] = []
  for (const item of value) {
    const parsed = await jsonFlag(context, flag, String(item))
    if (Array.isArray(parsed)) items.push(...parsed)
    else items.push(parsed)
  }
  return items
}

/** The value of a string flag: the text, or the text of the file that `@<path>` names. */
async function stringOfFlag(context: Context, value: string): Promise<string> {
  return value.startsWith('@') ? readText(context.path(value.slice(1))) : value
}

/** The value that a flag gives to an attribute, or `undefined` when the flag does not fit it. */
async function attributeOfFlag(
  context: Context,
  spec: AttributeSpec,
  value: unknown,
): Promise<unknown> {
  const flag = kebab(spec.name)
  switch (spec.value.shape) {
    case 'string':
      return typeof value === 'string' ? stringOfFlag(context, value) : undefined
    case 'boolean':
    case 'strings':
      return value
    case 'objects':
      return Array.isArray(value) ? objectsOfFlag(context, flag, value) : undefined
    case 'json':
      return jsonFlag(context, flag, String(value))
  }
}

/** The entry of the flags of `add`. */
async function entryOfFlags(
  context: Context,
  kind: Kind,
  options: Record<string, unknown>,
): Promise<Entry> {
  const entry: Entry = {}
  for (const spec of attributeSpecs(kind.type)) {
    const value = options[spec.name]
    if (value === undefined || spec.name === 'name') continue
    const attribute = await attributeOfFlag(context, spec, value)
    if (attribute !== undefined) entry[spec.name] = attribute
  }
  for (const spec of relationshipSpecs(kind.type)) {
    const value = options[spec.name]
    if (value !== undefined) entry[spec.name] = value
  }
  return entry
}

/** A table with a header and columns that line up. */
export function table(rows: string[][]): string {
  const widths: number[] = []
  for (const row of rows)
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length)
    })
  return rows
    .map(row =>
      row
        .map((cell, index) => cell.padEnd(widths[index] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

function cellOf(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return '-'
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => cellOf(item)).join(',')
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** Finds a resource by its id or its name, or fails. */
async function found(context: Context, kind: Kind, flags: ServerSettings, ref: string) {
  const record = await context.api(flags).find(kind.type, ref)
  if (record === null) throw new CliError(`No ${kind.noun} has the id or name ${ref}.`)
  return record
}

const label = (record: ApiRecord) => {
  const name = record.attributes['name']
  return `${typeof name === 'string' ? name : record.id} (${record.id})`
}

const settings = (cmd: Command): ServerSettings => cmd.optsWithGlobals()

/** The help text of the `--file` option of `add`. */
function fileHelp(kind: Kind): string {
  if (kind.type === 'skill') return 'Read the fields from a SKILL.md, JSON or YAML file.'
  if (kind.type === 'livery')
    return 'Read the livery file (JSON or YAML), or an entry with a document.'
  return 'Read the fields from a JSON or YAML file.'
}

/** The option of `add` for one relationship. */
function relationshipOption(spec: RelationshipSpec): Option {
  const flag = `--${kebab(spec.name)} <name>`
  if (!spec.many) return new Option(flag, `Set the ${spec.type}, by name or id.`)
  return new Option(flag, `Add a ${spec.type} by name or id. Use it again for more.`).argParser(
    collect,
  )
}

/** The subcommand `add` of a kind. */
function addSubcommand(context: Context, command: Command, kind: Kind): void {
  const add = command
    .command('add')
    .description(`Add a ${kind.noun}. Give the fields as flags, or in a file with --file.`)
    .argument('[name]', `The name of the ${kind.noun}.`)
    .option('-f, --file <path>', fileHelp(kind))
  for (const spec of attributeSpecs(kind.type))
    if (spec.name !== 'name')
      for (const option of attributeOptions(kind, spec)) add.addOption(option)
  for (const spec of relationshipSpecs(kind.type)) add.addOption(relationshipOption(spec))
  add.action(async (name: string | undefined, options: Record<string, unknown>, cmd: Command) => {
    const file = options['file']
    let entry: Entry = {}
    if (typeof file === 'string') {
      const path = context.path(file)
      entry = await expandEntry(kind, await loadEntryFile(kind, path), context.cwd)
    }
    entry = { ...entry, ...(await entryOfFlags(context, kind, options)) }
    if (name !== undefined) entry['name'] = name
    const api = context.api(settings(cmd))
    const write = await writeOf(api, kind, entry)
    const record = await api.create(
      kind.type,
      write.attributes,
      Object.keys(write.relationships).length === 0 ? undefined : write.relationships,
    )
    context.out(`Added ${kind.noun} ${label(record)}.\n`)
  })
}

/** The table of the `list` subcommand: a header and a row for each record. */
function listTable(kind: Kind, records: ApiRecord[]): string {
  const header = ['NAME', 'ID', ...kind.columns.map(column => kebab(column).toUpperCase())]
  const rows = records.map(record => [
    cellOf(record.attributes['name']),
    record.id,
    ...kind.columns.map(column => cellOf(record.attributes[column])),
  ])
  return `${table([header, ...rows])}\n`
}

/** The subcommand `list` of a kind. */
function listSubcommand(context: Context, command: Command, kind: Kind): void {
  command
    .command('list')
    .description(`List the ${kind.plural}.`)
    .option('--json', 'Write the resources as JSON.')
    .action(async (options: { json?: boolean }, cmd: Command) => {
      const records = await context.api(settings(cmd)).list(kind.type)
      if (options.json === true) context.out(`${JSON.stringify(records, null, 2)}\n`)
      else if (records.length === 0) context.out(`No ${kind.plural}.\n`)
      else context.out(listTable(kind, records))
    })
}

/** The subcommand `show` of a kind. */
function showSubcommand(context: Context, command: Command, kind: Kind): void {
  command
    .command('show')
    .description(`Show one ${kind.noun}.`)
    .argument('<name>', 'The name or the id.')
    .option('--yaml', 'Write the resource as YAML. The default is JSON.')
    .action(async (ref: string, options: { yaml?: boolean }, cmd: Command) => {
      const record = await found(context, kind, settings(cmd), ref)
      context.out(options.yaml === true ? toYaml(record) : `${JSON.stringify(record, null, 2)}\n`)
    })
}

/** The subcommand `remove` of a kind. */
function removeSubcommand(context: Context, command: Command, kind: Kind): void {
  command
    .command('remove')
    .alias('rm')
    .description(`Remove one ${kind.noun}.`)
    .argument('<name>', 'The name or the id.')
    .action(async (ref: string, _options: unknown, cmd: Command) => {
      const flags = settings(cmd)
      const record = await found(context, kind, flags, ref)
      await context.api(flags).remove(kind.type, record.id)
      context.out(`Removed ${kind.noun} ${label(record)}.\n`)
    })
}

/** The command of one kind, with `add`, `list`, `show` and `remove`. */
export function kindCommand(context: Context, parent: Command, kind: Kind): Command {
  const command = parent
    .command(kind.command)
    .description(`Manage the ${kind.plural} of the registry.`)
  addSubcommand(context, command, kind)
  listSubcommand(context, command, kind)
  showSubcommand(context, command, kind)
  removeSubcommand(context, command, kind)
  return command
}

// An entry is one resource as a user writes it: in a config file of `apply`, in a file of
// `add --file`, or from the flags of `add`. It has the attributes of the resource, and each
// relationship as a name or an id (or a list of them). An entry with `file` reads the rest of
// its fields from that file.
import { readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { JsonValue } from '@foreman-ts/protocol'
import { skillAttributes } from '@foreman-ts/registry'
import { skillMd } from '@foreman-ts/skills/skill-md'
import type { ApiRelationship, ForemanApi } from './api'
import { isObject } from './api'
import { CliError } from './io'
import { attributeSpecs, nounOf, relationshipSpecs } from './kinds'
import type { Kind, RelationshipSpec } from './kinds'

export type Entry = Record<string, unknown>

/** The write of one resource: its attributes and its relationships, with ids. */
export interface ResourceWrite {
  name: string
  attributes: Record<string, JsonValue>
  relationships: Record<string, ApiRelationship>
}

/** A JSON copy of a value, or an error that names `where`. */
export function toJson(value: unknown, where: string): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map((item, index) => toJson(item, `${where}[${index}]`))
  if (!isObject(value)) throw new CliError(`${where} is not a JSON value.`)
  const out: Record<string, JsonValue> = {}
  for (const [key, item] of Object.entries(value)) out[key] = toJson(item, `${where}.${key}`)
  return out
}

/** The data of a JSON or YAML file. */
export async function readDataFile(path: string): Promise<unknown> {
  const text = await readText(path)
  const extension = extname(path).toLowerCase()
  try {
    return extension === '.yaml' || extension === '.yml' ? parseYaml(text) : JSON.parse(text)
  } catch (error) {
    throw new CliError(
      `The file ${path} is not valid ${extension === '.json' ? 'JSON' : 'YAML'}: ${messageOf(error)}`,
    )
  }
}

export async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    throw new CliError(`The CLI cannot read the file ${path}.`)
  }
}

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

/** The entry of a `SKILL.md` file. */
async function loadSkillMd(path: string): Promise<Entry> {
  const text = await readText(path)
  let skill
  try {
    skill = skillMd.decode(text, { path })
  } catch (error) {
    throw new CliError(`The skill file ${path} is not valid: ${messageOf(error)}`)
  }
  return {
    ...skillAttributes(skill),
    ...(skill.livery === undefined ? {} : { livery: skill.livery }),
  }
}

/**
 * The entry of a file: a `SKILL.md` file for a skill, or a JSON or YAML file. For a livery, a
 * file with no `document` field is the livery document itself.
 */
export async function loadEntryFile(kind: Kind, path: string): Promise<Entry> {
  const extension = extname(path).toLowerCase()
  if (extension === '.md') {
    if (kind.type !== 'skill') throw new CliError(`A ${kind.noun} cannot come from a .md file.`)
    return loadSkillMd(path)
  }
  if (!['.json', '.yaml', '.yml'].includes(extension))
    throw new CliError(`The file ${path} must be .json, .yaml, .yml or .md.`)
  const data = await readDataFile(path)
  if (!isObject(data)) throw new CliError(`The file ${path} must hold an object.`)
  if (kind.type === 'livery' && !('document' in data)) return { name: data['name'], document: data }
  return data
}

/** The entry with the fields of its `file`, when it has one. The entry fields win. */
export function expandEntry(kind: Kind, entry: Entry, base: string): Promise<Entry> {
  return expandFiles(kind, entry, base, [])
}

/** `read` has the files that the entry came from, so a file that reads itself is an error. */
async function expandFiles(
  kind: Kind,
  entry: Entry,
  base: string,
  read: readonly string[],
): Promise<Entry> {
  const file = entry['file']
  if (file === undefined) return entry
  if (typeof file !== 'string') throw new CliError(`The file of a ${kind.noun} must be a path.`)
  const path = isAbsolute(file) ? file : resolve(base, file)
  if (read.includes(path)) throw new CliError(`The file ${path} reads itself.`)
  const { file: _file, ...rest } = entry
  const next = await loadEntryFile(kind, path)
  const loaded = await expandFiles(kind, next, dirname(path), [...read, path])
  return { ...loaded, ...rest }
}

/** Finds the id of a related resource by its id or its name. */
export async function relatedId(api: ForemanApi, type: Kind['type'], ref: string) {
  const record = await api.find(type, ref)
  if (record === null) throw new CliError(`No ${nounOf(type)} has the id or name ${ref}.`)
  return record.id
}

/** The relationship that an entry field writes: the ids of the resources that the field names. */
async function relationshipOf(
  api: ForemanApi,
  field: { kind: Kind; key: string; link: RelationshipSpec; value: unknown },
): Promise<ApiRelationship> {
  const { kind, key, link, value } = field
  if (link.many) {
    const ids = []
    for (const ref of Array.isArray(value) ? value : [value]) {
      if (typeof ref !== 'string')
        throw new CliError(`Each item of ${kind.noun}.${key} must be a name or an id.`)
      ids.push({ type: link.type, id: await relatedId(api, link.type, ref) })
    }
    return { data: ids }
  }
  if (value === null) return { data: null }
  if (typeof value !== 'string') throw new CliError(`${kind.noun}.${key} must be a name or an id.`)
  return { data: { type: link.type, id: await relatedId(api, link.type, value) } }
}

/** The write of an entry: it checks each field and finds the id of each relationship. */
export async function writeOf(api: ForemanApi, kind: Kind, entry: Entry): Promise<ResourceWrite> {
  const attributes: Record<string, JsonValue> = {}
  const relationships: Record<string, ApiRelationship> = {}
  const specs = attributeSpecs(kind.type)
  const links = relationshipSpecs(kind.type)
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined) continue
    if (specs.some(spec => spec.name === key)) {
      attributes[key] = toJson(value, `${kind.noun}.${key}`)
      continue
    }
    const link = links.find(spec => spec.name === key)
    if (link === undefined) throw new CliError(`A ${kind.noun} has no field ${key}.`)
    relationships[key] = await relationshipOf(api, { kind, key, link, value })
  }
  const name = attributes['name']
  if (typeof name !== 'string' || name === '') throw new CliError(`A ${kind.noun} needs a name.`)
  return { name, attributes, relationships }
}

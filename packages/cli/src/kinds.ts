// The eight registry kinds of the CLI (decision 18) and the shape of their values. The flags of
// `add` come from the JSON Schema of each writable attribute in RESOURCES, so a new attribute in
// the protocol gets a flag with no change here.
import { RESOURCES } from '@foreman-ts/protocol'
import type { JsonSchema, ResourceType } from '@foreman-ts/protocol'

export interface Kind {
  /** The command: `foreman <command> add`. */
  command: string
  type: ResourceType
  /** The key of the kind in a config file of `apply`. */
  configKey: string
  /** The name of one resource in a message. */
  noun: string
  /** The name of many resources in a message. */
  plural: string
  /** The attributes that `list` shows after the name and the id. */
  columns: string[]
}

export const KINDS: readonly Kind[] = [
  {
    command: 'provider',
    type: 'provider',
    configKey: 'providers',
    noun: 'provider',
    plural: 'providers',
    columns: ['kind', 'credentialRef'],
  },
  {
    command: 'tool',
    type: 'tool',
    configKey: 'tools',
    noun: 'tool',
    plural: 'tools',
    columns: ['execution', 'approval'],
  },
  {
    command: 'rule',
    type: 'rule',
    configKey: 'rules',
    noun: 'rule',
    plural: 'rules',
    columns: [],
  },
  {
    command: 'livery',
    type: 'livery',
    configKey: 'liveries',
    noun: 'livery',
    plural: 'liveries',
    columns: [],
  },
  {
    command: 'skill',
    type: 'skill',
    configKey: 'skills',
    noun: 'skill',
    plural: 'skills',
    columns: ['version', 'enabled'],
  },
  {
    command: 'mcp',
    type: 'mcp-server',
    configKey: 'mcpServers',
    noun: 'MCP server',
    plural: 'MCP servers',
    columns: ['transport'],
  },
  {
    command: 'hook',
    type: 'hook',
    configKey: 'hooks',
    noun: 'hook',
    plural: 'hooks',
    columns: ['event', 'enabled'],
  },
  {
    command: 'agent',
    type: 'agent',
    configKey: 'agents',
    noun: 'agent',
    plural: 'agents',
    columns: ['kind', 'model'],
  },
]

/** How the CLI reads the value of one attribute. */
export type ValueShape =
  | { shape: 'string'; nullable: boolean; choices?: string[] }
  | { shape: 'boolean' }
  | { shape: 'strings' }
  | { shape: 'objects' }
  | { shape: 'json' }

export interface AttributeSpec {
  name: string
  value: ValueShape
}

export interface RelationshipSpec {
  name: string
  type: ResourceType
  many: boolean
}

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const typesOf = (schema: JsonSchema): string[] => {
  const type = schema['type']
  if (typeof type === 'string') return [type]
  return Array.isArray(type) ? type.filter((item): item is string => typeof item === 'string') : []
}

/** The shape of a string attribute: nullable or not, and the values that it allows. */
function stringShape(schema: JsonSchema, types: string[]): ValueShape {
  const values = schema['enum']
  const choices = Array.isArray(values)
    ? values.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    shape: 'string',
    nullable: types.includes('null'),
    ...(choices === undefined ? {} : { choices }),
  }
}

/** The shape of an array attribute: a list of strings, or a list of objects. */
function arrayShape(schema: JsonSchema): ValueShape {
  const items = schema['items']
  const itemTypes = isSchema(items) ? typesOf(items) : []
  return itemTypes.includes('string') ? { shape: 'strings' } : { shape: 'objects' }
}

/** The shape of the value of an attribute schema. */
export function shapeOf(schema: JsonSchema): ValueShape {
  const types = typesOf(schema)
  if (types.includes('string')) return stringShape(schema, types)
  if (types.includes('boolean')) return { shape: 'boolean' }
  if (types.includes('array')) return arrayShape(schema)
  return { shape: 'json' }
}

/** The writable attributes of a resource type, in the order of the protocol. */
export function attributeSpecs(type: ResourceType): AttributeSpec[] {
  const attributes: Record<string, JsonSchema> = RESOURCES[type].attributes
  return Object.entries(attributes)
    .filter(([, schema]) => schema['readOnly'] !== true)
    .map(([name, schema]) => ({ name, value: shapeOf(schema) }))
}

/** The writable relationships of a resource type. */
export function relationshipSpecs(type: ResourceType): RelationshipSpec[] {
  const relationships: Record<string, { type: ResourceType; many: boolean; readOnly?: boolean }> =
    RESOURCES[type].relationships
  return Object.entries(relationships)
    .filter(([, relationship]) => relationship.readOnly !== true)
    .map(([name, relationship]) => ({ name, type: relationship.type, many: relationship.many }))
}

/** The noun of a resource type, as `MCP server`. */
export function nounOf(type: ResourceType): string {
  return KINDS.find(kind => kind.type === type)?.noun ?? type
}

/** `inputSchema` gives `input-schema`. */
export const kebab = (name: string) => name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)

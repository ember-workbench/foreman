// A small check of a value against a JSON Schema. It knows only the keywords that the livery
// schema uses (SCHEMA_KEYWORDS). A unit test fails when the schema uses another keyword. The
// browser runs this check, so it does not use Ajv: Ajv compiles code with `new Function`, and a
// strict Content Security Policy refuses that. A unit test checks that Ajv gives the same
// answers (ADR 0145).
import type { JsonSchema } from '@foreman-ts/protocol'

/** One problem of a value: a JSON pointer to it, and what is wrong with it. */
export interface Issue {
  path: string
  message: string
}

/** The keywords that `checkSchema` knows. The annotations have no effect. */
export const SCHEMA_KEYWORDS: readonly string[] = [
  // annotations
  '$schema',
  '$id',
  'title',
  'description',
  // checks
  'type',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'enum',
  'minLength',
  'format',
]

type Node = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const escape = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1')

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer'
  return typeof value
}

function hasType(value: unknown, type: string): boolean {
  const actual = typeOf(value)
  return actual === type || (type === 'number' && actual === 'integer')
}

const FORMATS: Record<string, { test: (value: string) => boolean; message: string }> = {
  'uri-reference': { test: value => !/\s/.test(value), message: 'must be a URI reference' },
}

const article = (type: string) => (/^[aeiou]/.test(type) ? 'an' : 'a')

/** The first problem that ends the check of a value: a wrong type, or a value not in the enum. */
function blockingIssue(schema: Node, value: unknown, path: string): Issue | undefined {
  const type = schema['type']
  if (typeof type === 'string' && !hasType(value, type)) {
    return { path, message: `must be ${article(type)} ${type}` }
  }
  const allowed = schema['enum']
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    return { path, message: `must be one of: ${allowed.join(', ')}` }
  }
  return undefined
}

function stringIssues(schema: Node, value: unknown, path: string): Issue[] {
  if (typeof value !== 'string') return []
  const issues: Issue[] = []
  const min = schema['minLength']
  if (typeof min === 'number' && value.length < min) {
    issues.push({ path, message: `must have at least ${min} character${min === 1 ? '' : 's'}` })
  }
  const format = FORMATS[String(schema['format'])]
  if (format !== undefined && !format.test(value)) issues.push({ path, message: format.message })
  return issues
}

function itemIssues(schema: Node, value: unknown, path: string): Issue[] {
  const items = schema['items']
  if (!Array.isArray(value) || !isRecord(items)) return []
  return value.flatMap((item, index) => checkValue(items, item, `${path}/${index}`))
}

function checkValue(schema: Node, value: unknown, path: string): Issue[] {
  const blocking = blockingIssue(schema, value, path)
  if (blocking !== undefined) return [blocking]
  return [
    ...stringIssues(schema, value, path),
    ...itemIssues(schema, value, path),
    ...(isRecord(value) ? objectIssues(schema, value, path) : []),
  ]
}

function requiredIssues(schema: Node, value: Record<string, unknown>, path: string): Issue[] {
  const required = Array.isArray(schema['required']) ? (schema['required'] as string[]) : []
  return required
    .filter(key => !(key in value))
    .map(key => ({ path: `${path}/${escape(key)}`, message: 'is required' }))
}

function unknownKeyIssues(schema: Node, value: Record<string, unknown>, path: string): Issue[] {
  const properties = isRecord(schema['properties']) ? schema['properties'] : {}
  const extra = schema['additionalProperties']
  return Object.keys(value)
    .filter(key => !(key in properties))
    .flatMap(key => {
      const at = `${path}/${escape(key)}`
      if (extra === false) return [{ path: at, message: 'is not a known field' }]
      return isRecord(extra) ? checkValue(extra, value[key], at) : []
    })
}

function propertyIssues(schema: Node, value: Record<string, unknown>, path: string): Issue[] {
  const properties = isRecord(schema['properties']) ? schema['properties'] : {}
  return Object.entries(properties).flatMap(([key, child]) =>
    key in value && isRecord(child) ? checkValue(child, value[key], `${path}/${escape(key)}`) : [],
  )
}

function objectIssues(schema: Node, value: Record<string, unknown>, path: string): Issue[] {
  return [
    ...requiredIssues(schema, value, path),
    ...unknownKeyIssues(schema, value, path),
    ...propertyIssues(schema, value, path),
  ]
}

/** The problems of `value` against `schema`, in a stable order. An empty list: no problem. */
export function checkSchema(schema: JsonSchema, value: unknown): Issue[] {
  return checkValue(schema, value, '')
}

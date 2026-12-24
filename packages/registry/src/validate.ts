// The checks of a create or an update body. The schemas come from the OpenAPI document of
// @foreman-ts/protocol, so the checks and the document cannot differ.
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ErrorObject, ValidateFunction } from 'ajv'
import { RESOURCES, liverySchema, openapiDocument } from '@foreman-ts/protocol'
import type { JsonObject, ResourceType } from '@foreman-ts/protocol'
import { ResourceError } from './errors'
import type { AttributesOf, RelationshipsOf } from './records'

const BASE = 'https://joegaudet.com/foreman/schemas/openapi.json'

/** The `data` of a create or an update body, after the checks. */
export interface WriteData<T extends ResourceType> {
  type: T
  id?: string
  attributes?: Partial<AttributesOf[T]>
  relationships?: RelationshipsOf<T>
}

interface WriteBody<T extends ResourceType> {
  data: WriteData<T>
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function makeAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: false, allErrors: false })
  ajv.addFormat('uri', /^[a-z][a-z0-9+.-]*:[^\s]+$/i)
  ajv.addFormat('uri-reference', /^\S*$/)
  ajv.addFormat('date-time', ISO_TIME)
  ajv.addSchema({ $id: BASE, components: { schemas: openapiDocument().components.schemas } })
  ajv.addSchema(liverySchema)
  return ajv
}

let shared: Ajv2020 | undefined
const ajv = () => (shared ??= makeAjv())

/** `tool-call` becomes `ToolCall`, as in the OpenAPI document. */
const pascal = (type: string) =>
  type
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')

function schema<T>(name: string): ValidateFunction<T> {
  const validate = ajv().getSchema<T>(`${BASE}#/components/schemas/${name}`)
  if (validate === undefined) throw new Error(`registry: no schema ${name}`)
  return validate
}

/** A name as one part of a JSON pointer (RFC 6901). */
const escapePart = (name: string) => name.replaceAll('~', '~0').replaceAll('/', '~1')
const unescapePart = (part: string) => part.replaceAll('~1', '/').replaceAll('~0', '~')

/** The JSON pointer of the first error of a check. */
function pointerOf(error: ErrorObject | undefined, prefix = ''): string {
  if (error === undefined) return prefix
  const params: Record<string, unknown> = error.params
  const extra =
    error.keyword === 'additionalProperties'
      ? `/${escapePart(String(params['additionalProperty']))}`
      : error.keyword === 'required'
        ? `/${escapePart(String(params['missingProperty']))}`
        : ''
  return `${prefix}${error.instancePath}${extra}`
}

function invalid(errors: ErrorObject[] | null | undefined, prefix = ''): ResourceError {
  const first = errors?.[0]
  const pointer = pointerOf(first, prefix)
  const field = unescapePart(pointer.split('/').at(-1) ?? '')
  const reason = first?.keyword === 'additionalProperties' ? 'is not writable' : first?.message
  return new ResourceError('invalid', `${field} ${reason ?? 'is not valid'}`.trim(), pointer)
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Checks the body of a create or an update of `type`, and gives its `data`. It refuses an
 * attribute that is not writable (read-only or unknown) and a read-only relationship.
 */
export function checkWrite<T extends ResourceType>(type: T, body: unknown): WriteData<T> {
  if (!isObject(body) || !isObject(body['data']))
    throw new ResourceError('bad-request', 'The body must be a JSON:API document with data.')
  if (body['data']['type'] !== type)
    throw new ResourceError('conflict', `The type must be ${type}.`, '/data/type')
  const validate = schema<WriteBody<T>>(`${pascal(type)}Write`)
  if (!validate(body)) throw invalid(validate.errors)
  checkRelationships(type, Object.keys(body.data.relationships ?? {}))
  return body.data
}

function checkRelationships(type: ResourceType, names: string[]): void {
  // A Map, because an object also has the names `constructor` and `toString`.
  const definitions = new Map<string, { readOnly?: boolean }>(
    Object.entries(RESOURCES[type].relationships),
  )
  for (const name of names) {
    const definition = definitions.get(name)
    if (definition === undefined)
      throw new ResourceError(
        'invalid',
        `${name} is not a relationship`,
        `/data/relationships/${name}`,
      )
    if (definition.readOnly === true)
      throw new ResourceError('invalid', `${name} is read-only`, `/data/relationships/${name}`)
  }
}

/** Checks a full set of attributes of `type`: each attribute is there and valid. */
export function checkAttributes<T extends ResourceType>(
  type: T,
  attributes: object,
): AttributesOf[T] {
  const validate = schema<AttributesOf[T]>(`${pascal(type)}Attributes`)
  if (!validate(attributes)) throw invalid(validate.errors, '/data/attributes')
  return attributes
}

/** Checks a value with the livery JSON Schema. Gives the problem, or null. */
export function liveryProblem(document: JsonObject): string | null {
  const validate = ajv().getSchema(liverySchema.$id)
  if (validate === undefined || validate(document)) return null
  const first = validate.errors?.[0]
  return `${first?.instancePath || '/'} ${first?.message ?? 'is not valid'}`
}

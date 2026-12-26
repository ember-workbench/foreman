// The OpenAPI document of the HTTP API. It comes from the resource definitions (resources.ts),
// so the document and the types cannot differ. `json/openapi.json` is a copy for Ruby, Python
// and other tools; a unit test checks that the copy is current.
import { ERROR_CODES } from './errors'
import {
  API_BASE,
  OPTIONAL_ATTRIBUTES,
  RESOURCES,
  RESOURCE_TYPES,
  SHARED_SCHEMAS,
  resourcePath,
} from './resources'
import type { JsonSchema, RelationshipDefinition, ResourceType } from './resources'
import { MEDIA_TYPE, PROTOCOL_VERSION, VERSION_HEADER } from './version'

export interface OpenApiDocument {
  openapi: '3.1.0'
  info: { title: string; version: string; description: string }
  paths: Record<string, Record<string, JsonSchema>>
  components: {
    schemas: Record<string, JsonSchema>
    securitySchemes: Record<string, JsonSchema>
    parameters: Record<string, JsonSchema>
  }
  security: Record<string, string[]>[]
}

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` })

/** `tool-call` becomes `ToolCall`. */
const pascal = (type: string) =>
  type
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')

const body = (schema: JsonSchema) => ({ content: { [MEDIA_TYPE]: { schema } } })

const identifier = (type: string): JsonSchema => ({
  type: 'object',
  required: ['type', 'id'],
  properties: { type: { const: type }, id: { type: 'string' } },
})

function relationshipSchema(definition: RelationshipDefinition): JsonSchema {
  const data = definition.many
    ? { type: 'array', items: identifier(definition.type) }
    : definition.nullable
      ? { oneOf: [identifier(definition.type), { type: 'null' }] }
      : identifier(definition.type)
  // `links.related` is the path of the related resources (ADR 0106). WarpDrive needs it.
  const links = { type: 'object', properties: { related: { type: 'string' } } }
  const schema: JsonSchema = { type: 'object', required: ['data'], properties: { data, links } }
  return definition.readOnly ? { ...schema, readOnly: true } : schema
}

/** The body of a create or an update: the writable attributes and the relationships. */
function writeSchema(type: ResourceType, writable: (readonly [string, JsonSchema | undefined])[]) {
  return {
    description: `The body of a create or an update. The server sets the read-only fields.`,
    type: 'object',
    required: ['data'],
    properties: {
      data: {
        type: 'object',
        required: ['type'],
        properties: {
          type: { const: type },
          id: { type: 'string' },
          attributes: {
            type: 'object',
            additionalProperties: false,
            properties: Object.fromEntries(writable),
          },
          relationships: ref(`${pascal(type)}Relationships`),
        },
      },
    },
  }
}

const resourceObjectSchema = (type: ResourceType, name: string): JsonSchema => ({
  type: 'object',
  required: ['type', 'id', 'attributes'],
  properties: {
    type: { const: type },
    id: { type: 'string' },
    attributes: ref(`${name}Attributes`),
    relationships: ref(`${name}Relationships`),
    links: { type: 'object', properties: { self: { type: 'string' } } },
  },
})

function resourceSchemas(type: ResourceType): Record<string, JsonSchema> {
  const name = pascal(type)
  const definition = RESOURCES[type]
  const attributes: Record<string, JsonSchema> = definition.attributes
  const relationships: Record<string, RelationshipDefinition> = definition.relationships
  const writable = Object.keys(attributes).filter(key => attributes[key]?.['readOnly'] !== true)
  const optional: readonly string[] =
    (OPTIONAL_ATTRIBUTES as Partial<Record<ResourceType, readonly string[]>>)[type] ?? []
  return {
    [`${name}Attributes`]: {
      type: 'object',
      required: Object.keys(attributes).filter(key => !optional.includes(key)),
      properties: attributes,
    },
    [`${name}Relationships`]: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(relationships).map(([key, value]) => [key, relationshipSchema(value)]),
      ),
    },
    [`${name}Resource`]: resourceObjectSchema(type, name),
    [`${name}Write`]: writeSchema(
      type,
      writable.map(key => [key, attributes[key]] as const),
    ),
  }
}

const ERROR_ANSWERS = {
  '400': 'The request is not valid, or no version is common to both sides.',
  '401': 'The request has no valid token.',
  '403': 'The `authorize` hook refused the request.',
  '429': 'Too many requests, or the budget is spent. Wait the seconds of `Retry-After`.',
}

function errorAnswers(extra: Record<string, string>) {
  const answers: Record<string, JsonSchema> = {}
  for (const [status, description] of Object.entries({ ...ERROR_ANSWERS, ...extra })) {
    answers[status] = { description, ...body(ref('ErrorDocument')) }
    if (status === '429')
      answers[status] = {
        ...answers[status],
        headers: {
          'Retry-After': {
            description: 'The number of seconds to wait before the next request.',
            schema: { type: 'integer', minimum: 0 },
          },
        },
      }
  }
  return answers
}

type Paths = Record<string, Record<string, JsonSchema>>

const ID_PARAMETER = { $ref: '#/components/parameters/id' }

/** The routes of the relationships of a resource: `GET /{type}/{id}/{relationship}`. */
function relatedPaths(type: ResourceType): Paths {
  const name = pascal(type)
  const relationships: Record<string, RelationshipDefinition> = RESOURCES[type].relationships
  return Object.fromEntries(
    Object.entries(relationships).map(([key, value]) => {
      const resource = ref(`${pascal(value.type)}Resource`)
      const data = value.many
        ? { type: 'array', items: resource }
        : { oneOf: [resource, { type: 'null' }] }
      const answer = { type: 'object', required: ['data'], properties: { data } }
      return [
        `${resourcePath(type)}/{id}/${key}`,
        {
          get: {
            operationId: `get${name}${key.charAt(0).toUpperCase()}${key.slice(1)}`,
            tags: [type],
            parameters: [ID_PARAMETER],
            responses: {
              '200': { description: `The ${key} of the ${type}.`, ...body(answer) },
              ...errorAnswers({ '404': `No ${type} has this id.` }),
            },
          },
        },
      ] as const
    }),
  )
}

/** The `GET` and `POST` routes of the collection of a resource. */
function collectionPath(type: ResourceType) {
  const name = pascal(type)
  const tag = [type]
  const list = {
    type: 'object',
    required: ['data'],
    properties: { data: { type: 'array', items: ref(`${name}Resource`) } },
  }
  return {
    get: {
      operationId: `list${name}`,
      tags: tag,
      responses: {
        '200': { description: `The ${type} resources.`, ...body(list) },
        ...errorAnswers({}),
      },
    },
    post: {
      operationId: `create${name}`,
      tags: tag,
      requestBody: { required: true, ...body(ref(`${name}Write`)) },
      responses: {
        '201': { description: `The new ${type}.`, ...body(document(type)) },
        ...errorAnswers({
          '409':
            type === 'turn'
              ? 'A turn with this id exists, or the session is busy (`session-busy`).'
              : 'A resource with this id or name exists.',
          ...NOT_WRITABLE,
        }),
      },
    },
  }
}

const NOT_WRITABLE = {
  '415': `The body is not ${MEDIA_TYPE}.`,
  '422': 'An attribute is not valid.',
}

const notFound = (type: ResourceType) => ({ '404': `No ${type} has this id.` })

const readItem = (type: ResourceType) => ({
  operationId: `get${pascal(type)}`,
  tags: [type],
  parameters: [ID_PARAMETER],
  responses: {
    '200': { description: `The ${type}.`, ...body(document(type)) },
    ...errorAnswers(notFound(type)),
  },
})

const updateItem = (type: ResourceType) => ({
  operationId: `update${pascal(type)}`,
  tags: [type],
  parameters: [ID_PARAMETER],
  requestBody: { required: true, ...body(ref(`${pascal(type)}Write`)) },
  responses: {
    '200': { description: `The changed ${type}.`, ...body(document(type)) },
    ...errorAnswers({ ...notFound(type), ...NOT_WRITABLE }),
  },
})

const deleteItem = (type: ResourceType) => ({
  operationId: `delete${pascal(type)}`,
  tags: [type],
  parameters: [ID_PARAMETER],
  responses: {
    '204': { description: `The ${type} is deleted.` },
    ...errorAnswers(notFound(type)),
  },
})

/** The `GET`, `PATCH` and `DELETE` routes of one resource. */
const itemPath = (type: ResourceType) => ({
  get: readItem(type),
  patch: updateItem(type),
  delete: deleteItem(type),
})

function resourcePaths(type: ResourceType): Paths {
  return {
    ...relatedPaths(type),
    [resourcePath(type)]: collectionPath(type),
    [`${resourcePath(type)}/{id}`]: itemPath(type),
  }
}

/** The document of one resource. */
const document = (type: ResourceType) => ({
  type: 'object',
  required: ['data'],
  properties: { data: ref(`${pascal(type)}Resource`) },
})

const BYTES = { '*/*': { schema: { type: 'string', format: 'binary' } } }

const STOP_DESCRIPTION =
  'Stops a turn. The turn goes to `cancelled`, and each tool call of the turn that runs goes to `cancelled`. A turn that has ended does not change.'

const UPLOAD_DESCRIPTION =
  'Uploads the bytes of the file. The body is the file, with any media type. The server sets `size` and `url`.'

function stopPaths(): OpenApiDocument['paths'] {
  return {
    [`${resourcePath('turn')}/{id}/stop`]: {
      post: {
        operationId: 'stopTurn',
        tags: ['turn'],
        description: STOP_DESCRIPTION,
        parameters: [ID_PARAMETER],
        responses: {
          '200': { description: 'The turn.', ...body(document('turn')) },
          ...errorAnswers({ '404': 'No turn has this id.' }),
        },
      },
    },
  }
}

function whoamiPaths(): OpenApiDocument['paths'] {
  return {
    [`${API_BASE}/whoami`]: {
      get: {
        operationId: 'getWhoami',
        tags: ['auth'],
        responses: {
          '200': { description: 'The principal of the token.', ...body(ref('PrincipalDocument')) },
          ...errorAnswers({}),
        },
      },
    },
  }
}

function attachmentPaths(): OpenApiDocument['paths'] {
  return {
    [`${resourcePath('attachment')}/{id}/content`]: {
      get: {
        operationId: 'getAttachmentContent',
        tags: ['attachment'],
        parameters: [ID_PARAMETER],
        responses: {
          '200': { description: 'The bytes of the file, with its media type.', content: BYTES },
          ...errorAnswers({ '404': 'No attachment has this id, or it has no content.' }),
        },
      },
      post: {
        operationId: 'uploadAttachment',
        tags: ['attachment'],
        description: UPLOAD_DESCRIPTION,
        parameters: [ID_PARAMETER],
        requestBody: { required: true, content: BYTES },
        responses: {
          '200': {
            description: 'The attachment with its size and URL.',
            ...body(document('attachment')),
          },
          ...errorAnswers({
            '404': 'No attachment has this id.',
            '409': 'The attachment has content.',
            '422': 'The file is larger than the limit of the server.',
          }),
        },
      },
    },
  }
}

/** The routes that are not the routes of a resource: stop, whoami and uploads (ADR 0101). */
function actionPaths(): OpenApiDocument['paths'] {
  return { ...stopPaths(), ...whoamiPaths(), ...attachmentPaths() }
}

/** The schemas of an error document. */
const errorSchemas = (): Record<string, JsonSchema> => ({
  ErrorDocument: {
    type: 'object',
    required: ['errors'],
    properties: { errors: { type: 'array', minItems: 1, items: ref('ErrorObject') } },
  },
  ErrorObject: {
    type: 'object',
    required: ['status', 'code', 'title'],
    properties: {
      status: { type: 'string' },
      code: { type: 'string', enum: Object.keys(ERROR_CODES) },
      title: { type: 'string' },
      detail: { type: 'string' },
      source: {
        type: 'object',
        properties: {
          pointer: { type: 'string' },
          parameter: { type: 'string' },
          header: { type: 'string' },
        },
      },
    },
  },
})

const versionSchema = (): JsonSchema => ({
  type: 'object',
  required: ['versions'],
  properties: { versions: { type: 'array', items: { type: 'integer', minimum: 1 } } },
})

const principalSchema = (): JsonSchema => ({
  description: 'The principal of the token of the request.',
  type: 'object',
  required: ['data'],
  properties: {
    data: {
      type: 'object',
      required: ['type', 'id'],
      properties: { type: { const: 'principal' }, id: { type: 'string' } },
    },
  },
})

/** The schemas that are not the schemas of a resource. */
const commonSchemas = (): Record<string, JsonSchema> => ({
  ...SHARED_SCHEMAS,
  ...errorSchemas(),
  Version: versionSchema(),
  PrincipalDocument: principalSchema(),
})

function versionPaths(): OpenApiDocument['paths'] {
  return {
    [`${API_BASE}/version`]: {
      get: {
        operationId: 'getVersion',
        tags: ['version'],
        security: [],
        responses: {
          '200': {
            description: 'The protocol versions of the server.',
            content: { 'application/json': { schema: ref('Version') } },
          },
          ...errorAnswers({}),
        },
      },
    },
  }
}

/** The OpenAPI 3.1 document of the Foreman HTTP API. */
export function openapiDocument(): OpenApiDocument {
  const schemas = commonSchemas()
  const paths = versionPaths()
  for (const type of RESOURCE_TYPES) {
    Object.assign(schemas, resourceSchemas(type))
    Object.assign(paths, resourcePaths(type))
  }
  Object.assign(paths, actionPaths())
  return {
    openapi: '3.1.0',
    info: {
      title: 'Foreman',
      version: String(PROTOCOL_VERSION),
      description: `The Foreman HTTP API. Each body is ${MEDIA_TYPE}. A client sends its versions in the ${VERSION_HEADER} header. See docs/protocol.md.`,
    },
    paths,
    components: {
      schemas,
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      parameters: { id: { name: 'id', in: 'path', required: true, schema: { type: 'string' } } },
    },
    security: [{ bearer: [] }],
  }
}

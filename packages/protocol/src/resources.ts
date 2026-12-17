// The JSON:API resources of Foreman (ADR 0008). Each definition has the JSON Schema of each
// attribute and the related type of each relationship. The OpenAPI document (openapi.ts) and
// the TypeScript types below come from the same definitions.
import type { JsonObject, JsonValue } from './json'
import { HUMAN_KINDS, SESSION_STATES, TOOL_CALL_STATES, TURN_MODES, TURN_STATES } from './machines'
import type { HumanKind, SessionState, ToolCallState, TurnMode, TurnState } from './machines'

/** A JSON Schema (2020-12). */
export type JsonSchema = { readonly [keyword: string]: unknown }

/** The path of the API. Each resource collection is under it. */
export const API_BASE = '/foreman'

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` })
const text = (extra: JsonSchema = {}): JsonSchema => ({ type: 'string', ...extra })
const nullableText = (extra: JsonSchema = {}): JsonSchema => ({
  type: ['string', 'null'],
  ...extra,
})
const oneOf = (values: readonly string[]): JsonSchema => ({ type: 'string', enum: [...values] })
const readOnly = (schema: JsonSchema): JsonSchema => ({ ...schema, readOnly: true })
const time = (): JsonSchema => readOnly(text({ format: 'date-time' }))
const nullableTime = (): JsonSchema => readOnly(nullableText({ format: 'date-time' }))
const count = (): JsonSchema => ({ type: ['integer', 'null'], minimum: 0 })
const names = (): JsonSchema => ({ type: 'array', items: text({ minLength: 1 }) })
const SKILL_NAME = text({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 64 })
const skillNames = (): JsonSchema => ({ type: 'array', items: SKILL_NAME })
const object = (): JsonSchema => ({ type: 'object' })

/** The schemas that more than one resource uses. They go in the OpenAPI components. */
export const SHARED_SCHEMAS: Record<string, JsonSchema> = {
  Usage: {
    type: 'object',
    required: ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'],
    properties: {
      inputTokens: { type: 'integer', minimum: 0 },
      outputTokens: { type: 'integer', minimum: 0 },
      cacheReadTokens: { type: 'integer', minimum: 0 },
      cacheWriteTokens: { type: 'integer', minimum: 0 },
    },
  },
  Trigger: {
    description: 'A rule trigger: a glob of files, a route name, a keyword or an agent id.',
    oneOf: ['glob', 'route', 'keyword', 'agent'].map(kind => ({
      type: 'object',
      required: [kind],
      additionalProperties: false,
      properties: { [kind]: text({ minLength: 1 }) },
    })),
  },
  MessagePart: {
    description:
      'A part of a message: text, a generative UI spec (Marquetry), a tool call, a file, the result of a tool call, or the thinking of the model.',
    oneOf: [
      {
        type: 'object',
        required: ['type', 'text'],
        properties: { type: { const: 'text' }, text: text() },
      },
      {
        type: 'object',
        required: ['type', 'spec'],
        properties: { type: { const: 'ui' }, spec: object() },
      },
      {
        type: 'object',
        required: ['type', 'toolCall'],
        properties: { type: { const: 'tool-call' }, toolCall: text() },
      },
      {
        type: 'object',
        required: ['type', 'name', 'mediaType', 'url'],
        properties: {
          type: { const: 'file' },
          name: text(),
          mediaType: text(),
          url: text({ format: 'uri' }),
        },
      },
      {
        description: 'The result of a tool call, for the history of the model.',
        type: 'object',
        required: ['type', 'toolCall'],
        properties: {
          type: { const: 'tool-result' },
          toolCall: text({ minLength: 1 }),
          result: {},
          error: nullableText(),
        },
      },
      {
        description: 'The thinking of the model. The provider checks the signature.',
        type: 'object',
        required: ['type', 'text'],
        properties: {
          type: { const: 'thinking' },
          text: text(),
          signature: nullableText(),
        },
      },
    ],
  },
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export type Trigger = { glob: string } | { route: string } | { keyword: string } | { agent: string }

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'ui'; spec: JsonObject }
  | { type: 'tool-call'; toolCall: string }
  | { type: 'file'; name: string; mediaType: string; url: string }
  | { type: 'tool-result'; toolCall: string; result?: JsonValue; error?: string | null }
  | { type: 'thinking'; text: string; signature?: string | null }

/** The skills that a session turns on or off for itself, by name (ADR 0101). */
export interface SessionSkills {
  enabled: string[]
  disabled: string[]
}

export interface SessionAttributes {
  title: string | null
  mode: TurnMode
  state: SessionState
  createdAt: string
  updatedAt: string
  skills?: SessionSkills
  /** The sum of the usage of the turns of the session. */
  usage?: Usage
  costUsd?: number
}

export interface TurnAttributes {
  state: TurnState
  author: 'user' | 'agent'
  authorId: string
  humanKind: HumanKind | null
  usage: Usage
  costUsd: number
  createdAt: string
  /** The time that the turn left `pending`, or null. */
  startedAt?: string | null
  /** The time that the turn got to a final state, or null. */
  endedAt?: string | null
  /** How the agents of a multi-agent turn take turns, or null for one agent. */
  mode?: TurnMode | null
}

export interface MessageAttributes {
  role: 'user' | 'assistant' | 'system' | 'tool'
  parts: MessagePart[]
  createdAt: string
}

export interface ToolCallAttributes {
  name: string
  arguments: JsonObject
  state: ToolCallState
  result: JsonValue
  error: string | null
  /** True when the output was above the limit and the result has only its start. */
  trimmed: boolean
  /** The handle that the agent uses to fetch the full output, when `trimmed` is true. */
  outputHandle: string | null
}

export const TOOL_EXECUTIONS = ['server', 'webhook', 'client', 'bridge'] as const
export const APPROVAL_POLICIES = ['auto', 'ask', 'deny'] as const

export interface ToolAttributes {
  name: string
  description: string
  inputSchema: JsonObject
  /** Where the tool runs (ADR 0008). */
  execution: (typeof TOOL_EXECUTIONS)[number]
  /** The approval policy (ADR 0009). */
  approval: (typeof APPROVAL_POLICIES)[number]
  webhookUrl: string | null
}

export interface RuleAttributes {
  name: string
  body: string
  triggers: Trigger[]
}

export interface SkillAttributes {
  name: string
  description: string
  body: string
  version: number
  tools: string[]
  triggers: Trigger[]
  pinned: boolean
  enabled: boolean
}

export const AGENT_KINDS = ['loop', 'ag-ui', 'a2a', 'mcp', 'sdk', 'acp', 'stdio'] as const

export interface AgentAttributes {
  name: string
  kind: (typeof AGENT_KINDS)[number]
  model: string | null
  instructions: string | null
  config: JsonObject
}

export const PROVIDER_KINDS = [
  'anthropic',
  'openai',
  'openai-compatible',
  'ollama',
  'webllm',
] as const

export interface ProviderAttributes {
  name: string
  kind: (typeof PROVIDER_KINDS)[number]
  baseUrl: string | null
  /** The name of the credential in the vault. The API never holds the secret (ADR 0009). */
  credentialRef: string | null
}

export interface McpServerAttributes {
  name: string
  transport: 'stdio' | 'streamable-http'
  url: string | null
  command: string | null
  args: string[]
}

export interface HookAttributes {
  name: string
  event: string
  url: string
  enabled: boolean
}

export interface LiveryAttributes {
  name: string
  /** The livery file. The livery JSON Schema checks it (schemas.ts). */
  document: JsonObject
}

export interface ApprovalAttributes {
  kind: HumanKind
  state: 'pending' | 'answered'
  prompt: string
  options: string[] | null
  answer: JsonValue
}

export interface BudgetAttributes {
  scope: 'session' | 'user'
  maxInputTokens: number | null
  maxOutputTokens: number | null
  maxCostUsd: number | null
  maxSteps: number | null
  timeoutMs: number | null
  used: Usage & { costUsd: number; steps: number }
}

/** A file of a session. The bytes go to `POST /foreman/attachments/{id}/content`. */
export interface AttachmentAttributes {
  name: string
  mediaType: string
  /** The size in bytes, or null before the upload. */
  size: number | null
  /** The URL of the content, or null before the upload. */
  url: string | null
  createdAt: string
}

/** A relationship of a definition: the related type, and one or many. */
export interface RelationshipDefinition {
  type: ResourceType
  many: boolean
  nullable?: boolean
  readOnly?: boolean
}

function one(type: ResourceType, extra: { nullable?: true; readOnly?: true } = {}) {
  return { type, many: false, ...extra } as const
}

function many(type: ResourceType, extra: { readOnly?: true } = {}) {
  return { type, many: true, ...extra } as const
}

/** The resource types of docs/protocol.md, in order. */
export const RESOURCE_TYPES = [
  'session',
  'turn',
  'message',
  'tool-call',
  'tool',
  'rule',
  'skill',
  'agent',
  'provider',
  'mcp-server',
  'hook',
  'livery',
  'approval',
  'budget',
  'attachment',
] as const
export type ResourceType = (typeof RESOURCE_TYPES)[number]

/** The definition of each resource: the JSON Schema of each attribute, and the relationships. */
export const RESOURCES = {
  session: {
    plural: 'sessions',
    attributes: {
      title: nullableText({ maxLength: 200 }),
      mode: oneOf(TURN_MODES),
      state: readOnly(oneOf(SESSION_STATES)),
      createdAt: time(),
      updatedAt: time(),
      skills: {
        type: 'object',
        required: ['enabled', 'disabled'],
        additionalProperties: false,
        properties: { enabled: skillNames(), disabled: skillNames() },
      },
      usage: readOnly(ref('Usage')),
      costUsd: readOnly({ type: 'number', minimum: 0 }),
    } satisfies Record<keyof SessionAttributes, JsonSchema>,
    relationships: {
      agents: many('agent'),
      turns: many('turn', { readOnly: true }),
      livery: one('livery', { nullable: true }),
      budget: one('budget', { nullable: true }),
    },
  },
  turn: {
    plural: 'turns',
    attributes: {
      state: readOnly(oneOf(TURN_STATES)),
      author: oneOf(['user', 'agent']),
      authorId: text({ minLength: 1 }),
      humanKind: readOnly({ type: ['string', 'null'], enum: [...HUMAN_KINDS, null] }),
      usage: readOnly(ref('Usage')),
      costUsd: readOnly({ type: 'number', minimum: 0 }),
      createdAt: time(),
      startedAt: nullableTime(),
      endedAt: nullableTime(),
      mode: { type: ['string', 'null'], enum: [...TURN_MODES, null] },
    } satisfies Record<keyof TurnAttributes, JsonSchema>,
    relationships: {
      session: one('session'),
      parent: one('turn', { nullable: true }),
      messages: many('message', { readOnly: true }),
      toolCalls: many('tool-call', { readOnly: true }),
      /** The agents of a multi-agent turn, in order (ADR 0101). */
      agents: many('agent'),
    },
  },
  message: {
    plural: 'messages',
    attributes: {
      role: oneOf(['user', 'assistant', 'system', 'tool']),
      parts: { type: 'array', items: ref('MessagePart') },
      createdAt: time(),
    } satisfies Record<keyof MessageAttributes, JsonSchema>,
    relationships: { turn: one('turn') },
  },
  'tool-call': {
    plural: 'tool-calls',
    attributes: {
      name: text({ minLength: 1 }),
      arguments: object(),
      state: readOnly(oneOf(TOOL_CALL_STATES)),
      result: readOnly({}),
      error: readOnly(nullableText()),
      trimmed: readOnly({ type: 'boolean' }),
      outputHandle: readOnly(nullableText()),
    } satisfies Record<keyof ToolCallAttributes, JsonSchema>,
    relationships: { turn: one('turn'), tool: one('tool', { nullable: true }) },
  },
  tool: {
    plural: 'tools',
    attributes: {
      name: text({ pattern: '^[a-zA-Z0-9_-]{1,64}$' }),
      description: text(),
      inputSchema: object(),
      execution: oneOf(TOOL_EXECUTIONS),
      approval: oneOf(APPROVAL_POLICIES),
      webhookUrl: nullableText({ format: 'uri' }),
    } satisfies Record<keyof ToolAttributes, JsonSchema>,
    relationships: {},
  },
  rule: {
    plural: 'rules',
    attributes: {
      name: text({ minLength: 1 }),
      body: text(),
      triggers: { type: 'array', items: ref('Trigger') },
    } satisfies Record<keyof RuleAttributes, JsonSchema>,
    relationships: {},
  },
  skill: {
    plural: 'skills',
    attributes: {
      name: text({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 64 }),
      description: text({ minLength: 1, maxLength: 1024 }),
      body: text(),
      version: readOnly({ type: 'integer', minimum: 1 }),
      tools: names(),
      triggers: { type: 'array', items: ref('Trigger') },
      pinned: { type: 'boolean' },
      enabled: { type: 'boolean' },
    } satisfies Record<keyof SkillAttributes, JsonSchema>,
    relationships: { livery: one('livery', { nullable: true }) },
  },
  agent: {
    plural: 'agents',
    attributes: {
      name: text({ minLength: 1 }),
      kind: oneOf(AGENT_KINDS),
      model: nullableText(),
      instructions: nullableText(),
      config: object(),
    } satisfies Record<keyof AgentAttributes, JsonSchema>,
    relationships: {
      provider: one('provider', { nullable: true }),
      skills: many('skill'),
      tools: many('tool'),
    },
  },
  provider: {
    plural: 'providers',
    attributes: {
      name: text({ minLength: 1 }),
      kind: oneOf(PROVIDER_KINDS),
      baseUrl: nullableText({ format: 'uri' }),
      credentialRef: nullableText(),
    } satisfies Record<keyof ProviderAttributes, JsonSchema>,
    relationships: {},
  },
  'mcp-server': {
    plural: 'mcp-servers',
    attributes: {
      name: text({ minLength: 1 }),
      transport: oneOf(['stdio', 'streamable-http']),
      url: nullableText({ format: 'uri' }),
      command: nullableText(),
      args: names(),
    } satisfies Record<keyof McpServerAttributes, JsonSchema>,
    relationships: {},
  },
  hook: {
    plural: 'hooks',
    attributes: {
      name: text({ minLength: 1 }),
      event: text({ minLength: 1 }),
      url: text({ format: 'uri' }),
      enabled: { type: 'boolean' },
    } satisfies Record<keyof HookAttributes, JsonSchema>,
    relationships: {},
  },
  livery: {
    plural: 'liveries',
    attributes: {
      name: text({ minLength: 1 }),
      document: object(),
    } satisfies Record<keyof LiveryAttributes, JsonSchema>,
    relationships: {},
  },
  approval: {
    plural: 'approvals',
    attributes: {
      kind: readOnly(oneOf(HUMAN_KINDS)),
      state: readOnly(oneOf(['pending', 'answered'])),
      prompt: readOnly(text()),
      options: readOnly({ type: ['array', 'null'], items: text() }),
      answer: {},
    } satisfies Record<keyof ApprovalAttributes, JsonSchema>,
    relationships: {
      turn: one('turn', { readOnly: true }),
      toolCall: one('tool-call', { nullable: true, readOnly: true }),
    },
  },
  budget: {
    plural: 'budgets',
    attributes: {
      scope: oneOf(['session', 'user']),
      maxInputTokens: count(),
      maxOutputTokens: count(),
      maxCostUsd: { type: ['number', 'null'], minimum: 0 },
      maxSteps: count(),
      timeoutMs: count(),
      used: readOnly({
        allOf: [
          ref('Usage'),
          {
            type: 'object',
            required: ['costUsd', 'steps'],
            properties: { costUsd: { type: 'number' }, steps: { type: 'integer' } },
          },
        ],
      }),
    } satisfies Record<keyof BudgetAttributes, JsonSchema>,
    relationships: {},
  },
  attachment: {
    plural: 'attachments',
    attributes: {
      name: text({ minLength: 1, maxLength: 255 }),
      mediaType: text({ minLength: 1 }),
      size: readOnly({ type: ['integer', 'null'], minimum: 0 }),
      url: readOnly(nullableText()),
      createdAt: time(),
    } satisfies Record<keyof AttachmentAttributes, JsonSchema>,
    relationships: { session: one('session') },
  },
} as const satisfies Record<
  ResourceType,
  {
    plural: string
    attributes: Record<string, JsonSchema>
    relationships: Record<string, RelationshipDefinition>
  }
>

/**
 * The attributes that a server can leave out of a resource, because they came after version 1
 * of the protocol (ADR 0101). They are not in the `required` list of the OpenAPI document.
 */
export const OPTIONAL_ATTRIBUTES = {
  session: ['skills', 'usage', 'costUsd'],
  turn: ['startedAt', 'endedAt', 'mode'],
} as const satisfies {
  [T in ResourceType]?: readonly (keyof (typeof RESOURCES)[T]['attributes'])[]
}

/** The path of a collection, or of one resource when `id` is given. */
export function resourcePath(type: ResourceType, id?: string): string {
  const collection = `${API_BASE}/${RESOURCES[type].plural}`
  return id === undefined ? collection : `${collection}/${encodeURIComponent(id)}`
}

/** A resource identifier object. */
export interface ResourceIdentifier<T extends string = ResourceType> {
  type: T
  id: string
}

/** The links of a relationship. `related` is the path of the related resources (ADR 0106). */
export interface RelationshipLinks {
  related?: string
}

export interface ToOne<T extends string> {
  data: ResourceIdentifier<T> | null
  links?: RelationshipLinks
}

export interface ToMany<T extends string> {
  data: ResourceIdentifier<T>[]
  links?: RelationshipLinks
}

type RelationshipsOf<T extends ResourceType> = {
  [
    K in keyof (typeof RESOURCES)[T]['relationships']
  ]?: (typeof RESOURCES)[T]['relationships'][K] extends {
    type: infer R extends string
    many: true
  }
    ? ToMany<R>
    : (typeof RESOURCES)[T]['relationships'][K] extends { type: infer R extends string }
      ? ToOne<R>
      : never
}

/** A JSON:API resource object. */
export interface ResourceObject<T extends ResourceType, A> {
  type: T
  id: string
  attributes: A
  relationships?: RelationshipsOf<T>
  links?: { self?: string }
}

export type SessionResource = ResourceObject<'session', SessionAttributes>
export type TurnResource = ResourceObject<'turn', TurnAttributes>
export type MessageResource = ResourceObject<'message', MessageAttributes>
export type ToolCallResource = ResourceObject<'tool-call', ToolCallAttributes>
export type ToolResource = ResourceObject<'tool', ToolAttributes>
export type RuleResource = ResourceObject<'rule', RuleAttributes>
export type SkillResource = ResourceObject<'skill', SkillAttributes>
export type AgentResource = ResourceObject<'agent', AgentAttributes>
export type ProviderResource = ResourceObject<'provider', ProviderAttributes>
export type McpServerResource = ResourceObject<'mcp-server', McpServerAttributes>
export type HookResource = ResourceObject<'hook', HookAttributes>
export type LiveryResource = ResourceObject<'livery', LiveryAttributes>
export type ApprovalResource = ResourceObject<'approval', ApprovalAttributes>
export type BudgetResource = ResourceObject<'budget', BudgetAttributes>
export type AttachmentResource = ResourceObject<'attachment', AttachmentAttributes>

/** Each resource object of the API. */
export type AnyResource =
  | SessionResource
  | TurnResource
  | MessageResource
  | ToolCallResource
  | ToolResource
  | RuleResource
  | SkillResource
  | AgentResource
  | ProviderResource
  | McpServerResource
  | HookResource
  | LiveryResource
  | ApprovalResource
  | BudgetResource
  | AttachmentResource

/** A JSON:API document with one resource or a list. */
export interface ResourceDocument<R extends AnyResource = AnyResource> {
  data: R | R[]
  included?: AnyResource[]
  meta?: JsonObject
  links?: { self?: string; next?: string | null; prev?: string | null }
}

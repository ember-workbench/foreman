// The registry (ADR 0008): tools, rules, skills, agents, providers, MCP servers, hooks and
// liveries. Each one is a JSON:API resource. The registry adds its own rules to the checks of
// the resource service: unique names, credential references and the livery JSON Schema.
import type { ResourceType } from '@foreman-ts/protocol'
import { parseSkill } from '@foreman-ts/skills'
import type { Skill } from '@foreman-ts/skills'
import { ResourceError } from './errors'
import type { AttributesOf, RecordOf } from './records'
import { Resources } from './resources'
import type { ResourceChange, ResourceRule, ResourcesOptions } from './resources'
import { liveryProblem } from './validate'

/** The kinds of the registry, in the order of the plan. */
export const REGISTRY_KINDS = [
  'tool',
  'rule',
  'skill',
  'agent',
  'provider',
  'mcp-server',
  'hook',
  'livery',
] as const satisfies readonly ResourceType[]
export type RegistryKind = (typeof REGISTRY_KINDS)[number]

/** True when `type` is a kind of the registry. */
export function isRegistryKind(type: string): type is RegistryKind {
  return REGISTRY_KINDS.some(kind => kind === type)
}

/**
 * A credential reference: a scheme and a name, as `vault:anthropic` or `env:OPENAI_API_KEY`.
 * A raw key (as `sk-…`) has no scheme, so the registry refuses it (ADR 0025).
 */
export const CREDENTIAL_REF = /^[a-z][a-z0-9-]*:[A-Za-z0-9_./-]{1,200}$/

/** True when `record` is a record of `kind`. */
function is<K extends ResourceType>(record: { type: string }, kind: K): record is RecordOf<K> {
  return record.type === kind
}

type AnyNamed = { id: string; attributes: object }

function nameOf(record: { attributes: object }): string | null {
  const attributes: Record<string, unknown> = { ...record.attributes }
  const name = attributes['name']
  return typeof name === 'string' ? name : null
}

const invalid = (field: string, message: string) =>
  new ResourceError('invalid', message, `/data/attributes/${field}`)

/** Refuses a new name that another resource of the kind has. */
async function checkName(
  resources: Resources,
  kind: RegistryKind,
  next: AnyNamed,
  before: AnyNamed | null,
): Promise<void> {
  const name = nameOf(next)
  if (name === null || (before !== null && nameOf(before) === name)) return
  const others = await resources.list(kind)
  if (others.some(other => other.id !== next.id && nameOf(other) === name))
    throw new ResourceError(
      'conflict',
      `A ${kind} with the name ${name} exists.`,
      '/data/attributes/name',
    )
}

function checkTool({ attributes }: RecordOf<'tool'>): void {
  if (attributes.execution === 'webhook' && !attributes.webhookUrl)
    throw invalid('webhookUrl', 'A webhook tool needs a webhookUrl.')
}

function checkProvider({ attributes }: RecordOf<'provider'>): void {
  const ref = attributes.credentialRef
  if (ref !== null && !CREDENTIAL_REF.test(ref))
    throw invalid(
      'credentialRef',
      'A credentialRef names a secret, as vault:<name>. It is never the secret.',
    )
}

function checkMcpServer({ attributes }: RecordOf<'mcp-server'>): void {
  if (attributes.transport === 'stdio' && !attributes.command)
    throw invalid('command', 'A stdio MCP server needs a command.')
  if (attributes.transport === 'streamable-http' && !attributes.url)
    throw invalid('url', 'A Streamable HTTP MCP server needs a url.')
}

function checkLivery({ attributes }: RecordOf<'livery'>): void {
  const problem = liveryProblem(attributes.document)
  if (problem !== null) throw invalid('document', `The livery is not valid: ${problem}`)
}

export type RegistryOptions = ResourcesOptions

export class Registry {
  /** The resource service of the registry. The server uses it for the other types too. */
  readonly resources: Resources

  constructor(options: RegistryOptions = {}) {
    const resources: Resources = new Resources({
      ...options,
      rules: [this.#rule(() => resources), ...(options.rules ?? [])],
    })
    this.resources = resources
  }

  #rule(resources: () => Resources): ResourceRule {
    return async (type, next, before) => {
      if (!isRegistryKind(type)) return
      await checkName(resources(), type, next, before)
      if (is(next, 'tool')) checkTool(next)
      if (is(next, 'provider')) checkProvider(next)
      if (is(next, 'mcp-server')) checkMcpServer(next)
      if (is(next, 'livery')) checkLivery(next)
    }
  }

  onChange(listener: (change: ResourceChange) => void): () => void {
    return this.resources.onChange(listener)
  }

  list<K extends RegistryKind>(kind: K): Promise<RecordOf<K>[]> {
    return this.resources.list(kind)
  }

  get<K extends RegistryKind>(kind: K, id: string): Promise<RecordOf<K> | null> {
    return this.resources.get(kind, id)
  }

  /** The resource of `kind` with `name`, or null. */
  async findByName<K extends RegistryKind>(kind: K, name: string): Promise<RecordOf<K> | null> {
    const records = await this.resources.list(kind)
    return records.find(record => nameOf(record) === name) ?? null
  }

  /** Registers a resource from a JSON:API body. */
  create<K extends RegistryKind>(kind: K, body: unknown): Promise<RecordOf<K>> {
    return this.resources.create(kind, body)
  }

  /** Changes a resource from a JSON:API body. */
  update<K extends RegistryKind>(kind: K, id: string, body: unknown): Promise<RecordOf<K>> {
    return this.resources.update(kind, id, body)
  }

  delete(kind: RegistryKind, id: string): Promise<boolean> {
    return this.resources.delete(kind, id)
  }

  /**
   * Registers a skill of `@foreman-ts/skills` (a SKILL.md file and its frontmatter). The skill
   * model checks it and throws InvalidSkillError. A skill with the same name gets a new
   * version. The resource keeps the fields of the skill resource (`skillAttributes`).
   */
  async putSkill(skill: Skill): Promise<RecordOf<'skill'>> {
    const attributes = skillAttributes(parseSkill(skill))
    const existing = await this.findByName('skill', attributes.name)
    return existing === null
      ? this.resources.insert('skill', { attributes })
      : this.resources.patch('skill', existing.id, attributes)
  }

  /** The enabled skills of the registry, as skills of `@foreman-ts/skills`. */
  async skills(): Promise<Skill[]> {
    const records = await this.resources.list('skill')
    return records.filter(record => record.attributes.enabled).map(skillOf)
  }
}

/**
 * The attributes of the skill resource of a skill: `allowed-tools` joins `tools`. The other
 * fields of the frontmatter (license, rules, livery, model, files) stay in the skill store.
 */
export function skillAttributes(
  skill: Skill,
): Pick<AttributesOf['skill'], 'name' | 'description' | 'body' | 'tools' | 'triggers' | 'pinned'> {
  const allowed = skill['allowed-tools']?.split(/\s+/).filter(Boolean) ?? []
  return {
    name: skill.name,
    description: skill.description,
    body: skill.body,
    tools: [...new Set([...(skill.tools ?? []), ...allowed])],
    triggers: skill.triggers ?? [],
    pinned: skill.pinned ?? false,
  }
}

/** The skill of a skill resource. Empty lists and a false `pinned` are left out. */
export function skillOf(record: RecordOf<'skill'>): Skill {
  const { name, description, body, tools, triggers, pinned } = record.attributes
  return {
    name,
    description,
    ...(tools.length > 0 ? { tools } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(pinned ? { pinned } : {}),
    body,
  }
}

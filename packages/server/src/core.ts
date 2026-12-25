// The link to @foreman-ts/core (ADR 0027). An `AgentFactory` gives the core `Agent` of an
// agent resource; the runtime runs it and sends its events to the clients. `loopAgents` makes
// a `LoopAgent` with the provider of the agent and the secret of the vault.
import { LoopAgent } from '@foreman-ts/core'
import type { Agent, LoopAgentConfig, Provider, SkillEntry, Tool } from '@foreman-ts/core'
import { skillOf } from '@foreman-ts/registry'
import type { RecordOf, Registry } from '@foreman-ts/registry'
import { loadSkillRunner } from '@foreman-ts/skills'
import type { Vault } from './vault'

/** What an agent factory gets with the agent resource. */
export interface AgentContext {
  /** The tools of the agent, from the registry. Each one runs where its resource says. */
  tools: Tool[]
  session: RecordOf<'session'>
  registry: Registry
}

/** Gives the core Agent of an agent resource, for one turn. */
export type AgentFactory = (
  agent: RecordOf<'agent'>,
  context: AgentContext,
) => Agent | Promise<Agent>

export interface LoopAgentsOptions {
  /** Makes the provider of a provider resource, with the secret of its credential reference. */
  createProvider(input: {
    provider: RecordOf<'provider'>
    secret: string | null
    agent: RecordOf<'agent'>
  }): Provider | Promise<Provider>
  /** Resolves the `credentialRef` of the provider. */
  vault?: Vault
  /** More settings of each LoopAgent: budgets, price, trim, summary, retry. */
  config?(agent: RecordOf<'agent'>): Partial<LoopAgentConfig>
}

/** The secret of the credential reference of a provider, or null. */
async function secretOf(
  provider: RecordOf<'provider'>,
  vault: Vault | undefined,
): Promise<string | null> {
  const ref = provider.attributes.credentialRef
  return ref === null ? null : ((await vault?.resolve(ref)) ?? null)
}

/** An agent factory of LoopAgents. An agent with no provider fails its turn. */
export function loopAgents(options: LoopAgentsOptions): AgentFactory {
  return async (agent, { tools, registry, session }) => {
    const providerId = agent.relationships?.provider?.data?.id
    const provider = providerId === undefined ? null : await registry.get('provider', providerId)
    if (provider === null) throw new Error(`The agent ${agent.attributes.name} has no provider.`)
    const secret = await secretOf(provider, options.vault)
    const instructions = agent.attributes.instructions
    const records = await skillsOf(agent, registry, session)
    const skills = records.map(skill => ({
      name: skill.attributes.name,
      description: skill.attributes.description,
    }))
    // The model reads the full text of a skill of its index with `load_skill` (ADR 0111).
    const activations = records.map(skill => ({
      skill: skillOf(skill),
      state: 'available' as const,
    }))
    return new LoopAgent({
      name: agent.attributes.name,
      provider: await options.createProvider({ provider, secret, agent }),
      model: agent.attributes.model ?? '',
      ...(instructions === null ? {} : { instructions }),
      tools: records.length > 0 ? [...tools, loadSkillRunner(activations)] : tools,
      ...(skills.length > 0 ? { skills } : {}),
      ...options.config?.(agent),
    })
  }
}

/**
 * The skills of an agent: each enabled skill that the agent names, or each enabled skill of the
 * registry when the agent names none. The skill lists of the session (ADR 0101) come last: a
 * name in `enabled` goes in, and a name in `disabled` goes out.
 */
async function skillsOf(
  agent: RecordOf<'agent'>,
  registry: Registry,
  session?: RecordOf<'session'>,
): Promise<RecordOf<'skill'>[]> {
  const named = agent.relationships?.skills?.data.map(ref => ref.id) ?? []
  const { enabled = [], disabled = [] } = session?.attributes.skills ?? {}
  const skills = await registry.list('skill')
  return skills
    .filter(
      skill =>
        enabled.includes(skill.attributes.name) ||
        (skill.attributes.enabled && (named.length === 0 || named.includes(skill.id))),
    )
    .filter(skill => !disabled.includes(skill.attributes.name))
}

/** The skill index of an agent: the name and the description of each skill of `skillsOf`. */
export async function skillIndex(
  agent: RecordOf<'agent'>,
  registry: Registry,
  session?: RecordOf<'session'>,
): Promise<SkillEntry[]> {
  return (await skillsOf(agent, registry, session)).map(skill => ({
    name: skill.attributes.name,
    description: skill.attributes.description,
  }))
}

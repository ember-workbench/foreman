// A skill store on a JSON:API registry (ADR 0024): the `skill` resources of the Foreman HTTP
// API (docs/protocol.md). It needs only a `fetch` function, so it runs on a server and in a
// browser. The skill resource has fewer fields than a skill; `put` reports the others in
// `lost`. The API has no versions of a skill, so the store has no `versions`.
import { MEDIA_TYPE, SUPPORTED_VERSIONS, VERSION_HEADER, resourcePath } from '@foreman-ts/protocol'
import type { SkillAttributes, SkillResource } from '@foreman-ts/protocol'
import {
  SkillStoreError,
  byName,
  canonicalSkill,
  isSkillName,
  lostFields,
  parseSkill,
  sameSkill,
} from '@foreman-ts/skills'
import type { Skill, SkillStore, StoredSkill } from '@foreman-ts/skills'

/** The skill fields that the skill resource holds. */
export const HTTP_SKILL_FIELDS = [
  'name',
  'description',
  'tools',
  'triggers',
  'pinned',
  'body',
] as const satisfies readonly (keyof Skill)[]

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface HttpSkillStoreOptions {
  /** The URL before `/foreman`, as `https://app.example.com/api`. */
  baseUrl: string
  /** The fetch function. The default is the global `fetch`. */
  fetch?: FetchLike
  /** More headers for each request, as `authorization`. A function runs for each request. */
  headers?:
    Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)
}

export interface HttpSkillStore extends SkillStore {
  readonly capabilities: { writable: true; fields: typeof HTTP_SKILL_FIELDS }
}

type Writable = Omit<SkillAttributes, 'version' | 'enabled'>

interface Answer {
  data?: unknown
  links?: { next?: string | null }
}

/** The skill of a resource: empty lists and a false `pinned` are left out. */
function toSkill(attributes: Writable): Skill {
  const skill: Skill = {
    name: attributes.name,
    description: attributes.description,
    body: attributes.body,
  }
  if (attributes.tools.length > 0) skill.tools = attributes.tools
  if (attributes.triggers.length > 0) skill.triggers = attributes.triggers
  if (attributes.pinned) skill.pinned = true
  return canonicalSkill(parseSkill(skill, 'skill resource'))
}

function toAttributes(skill: Skill): Writable {
  return {
    name: skill.name,
    description: skill.description,
    body: skill.body,
    tools: skill.tools ?? [],
    triggers: skill.triggers ?? [],
    pinned: skill.pinned ?? false,
  }
}

async function requestHeaders(
  options: HttpSkillStoreOptions,
  hasBody: boolean,
): Promise<Record<string, string>> {
  const extra = typeof options.headers === 'function' ? await options.headers() : options.headers
  const headers: Record<string, string> = {
    ...extra,
    accept: MEDIA_TYPE,
    [VERSION_HEADER]: SUPPORTED_VERSIONS.join(', '),
  }
  if (hasBody) headers['content-type'] = MEDIA_TYPE
  return headers
}

function parseAnswer(method: string, url: string, text: string): unknown {
  try {
    return text === '' ? null : JSON.parse(text)
  } catch (error) {
    throw new SkillStoreError(`${method} ${url} gave a body that is not JSON.`, { cause: error })
  }
}

function failureMessage(method: string, url: string, status: number, answer: unknown): string {
  const errors = (answer as { errors?: { title?: string; detail?: string }[] } | null)?.errors
  const titles = (errors ?? []).map(item => item.detail ?? item.title).filter(Boolean)
  return `${method} ${url} failed: ${status}${titles.length > 0 ? `: ${titles.join('; ')}` : ''}`
}

/** Makes a store on a JSON:API registry. */
export function httpSkillStore(options: HttpSkillStoreOptions): HttpSkillStore {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const collection = `${options.baseUrl.replace(/\/+$/, '')}${resourcePath('skill')}`

  async function request(
    method: string,
    url: string,
    body?: unknown,
  ): Promise<{ answer: Answer | null; date: string | null }> {
    const headers = await requestHeaders(options, body !== undefined)
    let response: Response
    try {
      response = await doFetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new SkillStoreError(`${method} ${url} failed: ${message}`, { cause: error })
    }
    const answer = parseAnswer(method, url, await response.text())
    if (!response.ok) {
      throw new SkillStoreError(failureMessage(method, url, response.status, answer))
    }
    return { answer: answer as Answer | null, date: response.headers.get('date') }
  }

  function toStored(resource: SkillResource, date: string | null): StoredSkill {
    const meta = (resource as { meta?: { updatedAt?: unknown } }).meta
    const updatedAt =
      typeof meta?.updatedAt === 'string'
        ? meta.updatedAt
        : new Date(date ?? Date.now()).toISOString()
    return { skill: toSkill(resource.attributes), version: resource.attributes.version, updatedAt }
  }

  async function all(): Promise<{ resource: SkillResource; date: string | null }[]> {
    const out: { resource: SkillResource; date: string | null }[] = []
    let url: string | null = collection
    for (let page = 0; url !== null && page < 10_000; page += 1) {
      const { answer, date }: { answer: Answer | null; date: string | null } = await request(
        'GET',
        url,
      )
      const data = Array.isArray(answer?.data) ? (answer.data as SkillResource[]) : []
      for (const resource of data) out.push({ resource, date })
      const next: string | null | undefined = answer?.links?.next
      url = next ? new URL(next, url).toString() : null
    }
    return out
  }

  async function find(name: string) {
    if (!isSkillName(name)) return undefined
    return (await all()).find(item => item.resource.attributes.name === name)
  }

  async function write(method: 'POST' | 'PATCH', url: string, data: object) {
    const { answer, date } = await request(method, url, { data })
    return toStored(answer?.data as SkillResource, date)
  }

  return {
    capabilities: { writable: true, fields: HTTP_SKILL_FIELDS },

    async list() {
      return (await all())
        .map(({ resource, date }) => {
          const { skill, version, updatedAt } = toStored(resource, date)
          return { name: skill.name, description: skill.description, version, updatedAt }
        })
        .sort(byName)
    },

    async get(name, query) {
      const found = await find(name)
      if (!found) return undefined
      const stored = toStored(found.resource, found.date)
      if (query?.version !== undefined && query.version !== stored.version) return undefined
      return stored
    },

    async put(input) {
      const skill = parseSkill(input, 'HTTP store')
      const lost = lostFields(skill, HTTP_SKILL_FIELDS)
      const attributes = toAttributes(skill)
      const found = await find(skill.name)
      if (found) {
        const stored = toStored(found.resource, found.date)
        if (sameSkill(stored.skill, toSkill(attributes))) return { ...stored, lost }
        const id = found.resource.id
        const url = `${collection}/${encodeURIComponent(id)}`
        return { ...(await write('PATCH', url, { type: 'skill', id, attributes })), lost }
      }
      return { ...(await write('POST', collection, { type: 'skill', attributes })), lost }
    },

    async delete(name) {
      const found = await find(name)
      if (!found) return false
      await request('DELETE', `${collection}/${encodeURIComponent(found.resource.id)}`)
      return true
    },
  }
}

// The skill model (ADR 0007, ADR 0020). A skill is the frontmatter of a `SKILL.md` file, its
// body, and the other text files of its folder.
import Ajv2020 from 'ajv/dist/2020.js'
import { skillSchema } from '@foreman-ts/protocol'
import type { Trigger } from '@foreman-ts/protocol'

export { skillSchema }
export type { Trigger }

/** The model hints of a skill. */
export interface SkillModelHints {
  /** The models to use first, in order. */
  prefer?: string[]
  /** The smallest context window that the skill needs. */
  minContextTokens?: number
}

/** The frontmatter of a `SKILL.md` file. The JSON Schema is `skillSchema`. */
export interface SkillMeta {
  name: string
  description: string
  license?: string
  compatibility?: string
  metadata?: Record<string, string>
  'allowed-tools'?: string
  tools?: string[]
  rules?: string[]
  livery?: string
  model?: SkillModelHints
  triggers?: Trigger[]
  pinned?: boolean
}

/** A skill: the frontmatter, the body and the other text files of the folder. */
export interface Skill extends SkillMeta {
  /** The Markdown after the frontmatter. */
  body: string
  /** The other files of the folder: a relative POSIX path to the text of the file. */
  files?: Record<string, string>
}

/** The frontmatter fields, in the order of the JSON Schema. */
export const SKILL_META_FIELDS = Object.keys(skillSchema.properties) as (keyof SkillMeta)[]

// The schema and the interface have the same fields.
const _sameFields: Record<keyof SkillMeta, unknown> = skillSchema.properties
void _sameFields

/** One problem of a skill. `path` is a JSON pointer ('' is the skill itself). */
export interface SkillIssue {
  path: string
  message: string
}

export type SkillValidation = { ok: true; skill: Skill } | { ok: false; issues: SkillIssue[] }

/** A value is not a valid skill. */
export class InvalidSkillError extends Error {
  readonly issues: SkillIssue[]

  constructor(issues: SkillIssue[], context?: string) {
    const list = issues.map(issue => `${issue.path || '/'}: ${issue.message}`).join('; ')
    super(`${context ? `${context}: ` : ''}The skill is not valid. ${list}`)
    this.name = 'InvalidSkillError'
    this.issues = issues
  }
}

const ajv = new Ajv2020({ allErrors: true, strict: true })
const checkMeta = ajv.compile(skillSchema)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const NAME = new RegExp(skillSchema.properties.name.pattern)

/** True when `name` is a valid skill name: lower-case letters, digits and single hyphens. */
export function isSkillName(name: string): boolean {
  return name.length <= skillSchema.properties.name.maxLength && NAME.test(name)
}

/** True when `path` is a relative POSIX path inside the folder, and not `SKILL.md`. */
export function isSafeFilePath(path: string): boolean {
  if (path === '' || path === 'SKILL.md' || path.startsWith('/') || path.includes('\\')) {
    return false
  }
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function escapePointer(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1')
}

function metaIssues(meta: Record<string, unknown>): SkillIssue[] {
  if (checkMeta(meta)) return []
  return (checkMeta.errors ?? []).map(error => {
    const extra = error.params['additionalProperty']
    if (error.keyword === 'additionalProperties' && typeof extra === 'string') {
      return { path: `/${escapePointer(extra)}`, message: 'is not a skill field' }
    }
    return { path: error.instancePath, message: error.message ?? 'is not valid' }
  })
}

function fileIssues(path: string, text: unknown): SkillIssue[] {
  const pointer = `/files/${escapePointer(path)}`
  const issues: SkillIssue[] = []
  if (!isSafeFilePath(path)) {
    issues.push({ path: pointer, message: 'must be a relative path in the folder' })
  }
  if (typeof text !== 'string') issues.push({ path: pointer, message: 'must be a string' })
  return issues
}

function filesIssues(files: unknown): SkillIssue[] {
  if (files === undefined) return []
  if (!isRecord(files)) return [{ path: '/files', message: 'must be an object' }]
  return Object.entries(files).flatMap(([path, text]) => fileIssues(path, text))
}

/** Checks a value against the skill model. It does not change the value. */
export function validateSkill(value: unknown): SkillValidation {
  if (!isRecord(value)) {
    return { ok: false, issues: [{ path: '', message: 'must be an object' }] }
  }
  const { body, files, ...meta } = value
  const issues = metaIssues(meta)
  if (typeof body !== 'string') issues.push({ path: '/body', message: 'must be a string' })
  issues.push(...filesIssues(files))
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, skill: value as unknown as Skill }
}

/** Checks a value and gives the skill, or throws `InvalidSkillError`. */
export function parseSkill(value: unknown, context?: string): Skill {
  const result = validateSkill(value)
  if (!result.ok) throw new InvalidSkillError(result.issues, context)
  return result.skill
}

/**
 * The same skill with the fields in a fixed order: the frontmatter in schema order, then
 * `body`, then `files`. It removes undefined fields and an empty `files`.
 */
export function canonicalSkill(skill: Skill): Skill {
  const out: Record<string, unknown> = {}
  for (const field of SKILL_META_FIELDS) {
    if (skill[field] !== undefined) out[field] = skill[field]
  }
  out['body'] = skill.body
  if (skill.files && Object.keys(skill.files).length > 0) {
    out['files'] = Object.fromEntries(
      Object.keys(skill.files)
        .sort()
        .map(path => [path, skill.files?.[path]]),
    )
  }
  return out as unknown as Skill
}

/** The frontmatter, the body and the files of a skill. */
export function splitSkill(skill: Skill): {
  meta: SkillMeta
  body: string
  files: Record<string, string>
} {
  const { body, files, ...rest } = canonicalSkill(skill)
  return { meta: rest, body, files: files ?? {} }
}

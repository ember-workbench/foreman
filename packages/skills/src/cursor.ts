// The Cursor rule codec (`.cursor/rules/<name>.mdc`). Cursor writes flat frontmatter that is
// not always YAML (`globs: *.ts` is a YAML alias), so this codec reads each line itself.
import { parse as parseYaml } from 'yaml'
import {
  baseName,
  firstLine,
  joinFrontmatter,
  lostFields,
  slugName,
  splitFrontmatter,
} from './codec'
import type { DecodeOptions, SkillCodec } from './codec'
import { InvalidSkillError, canonicalSkill, parseSkill } from './model'
import type { Skill } from './model'
import { globTriggers, globsOf } from './triggers'

export type { DecodeOptions, Encoded, SkillCodec } from './codec'

const CONTEXT = '.mdc'

function readValue(raw: string): unknown {
  const value = raw.trim()
  if (value === '') return undefined
  if (/^["'[]/.test(value)) {
    try {
      return parseYaml(value)
    } catch {
      return value
    }
  }
  return value
}

function readFields(matter: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const line of matter.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z][\w-]*):(.*)$/.exec(line)
    if (!match) {
      throw new InvalidSkillError(
        [{ path: '', message: `the line "${line}" is not a field` }],
        CONTEXT,
      )
    }
    fields[match[1] ?? ''] = readValue(match[2] ?? '')
  }
  return fields
}

function writeValue(value: string): string {
  return /[\n\r]|^["'\s[{]|\s$/.test(value) ? JSON.stringify(value) : value
}

function ruleName(options: DecodeOptions): string {
  if (options.name !== undefined) return options.name
  return options.path ? slugName(baseName(options.path, '.mdc')) : ''
}

function ruleDescription(described: unknown, body: string, options: DecodeOptions): string {
  if (typeof described === 'string' && described !== '') return described
  return options.description ?? firstLine(body) ?? 'A Cursor rule.'
}

function isAlways(value: unknown): boolean {
  return value === true || value === 'true'
}

export const cursorRule: SkillCodec<string> = {
  format: 'cursor',

  encode(skill) {
    const { globs, others } = globsOf(skill)
    const matter = [
      `description: ${writeValue(skill.description)}`,
      `globs:${globs.length > 0 ? ` ${globs.join(',')}` : ''}`,
      `alwaysApply: ${skill.pinned === true}`,
    ].join('\n')
    const kept: (keyof Skill)[] = ['name', 'description', 'body', 'pinned']
    if (!others) kept.push('triggers')
    return {
      value: joinFrontmatter(matter, skill.body),
      lost: lostFields(skill, kept),
      path: `.cursor/rules/${skill.name}.mdc`,
    }
  },

  decode(text, options: DecodeOptions = {}) {
    const { matter, body } = splitFrontmatter(text)
    const fields = matter === null ? {} : readFields(matter)
    const name = ruleName(options)
    const description = ruleDescription(fields['description'], body, options)
    const skill: Skill = { name, description, body }
    const triggers = globTriggers(fields['globs'])
    if (triggers) skill.triggers = triggers
    if (isAlways(fields['alwaysApply'])) skill.pinned = true
    return canonicalSkill(parseSkill(skill, CONTEXT))
  },
}

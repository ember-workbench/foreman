// The codec of a Markdown file with no frontmatter: AGENTS.md, CLAUDE.md and the Copilot
// repository instructions. The file is the body. A file in a folder applies to that folder,
// so a skill with one trigger `<folder>/**` goes in that folder (ADR 0021).
import { baseName, firstLine, lostFields, slugName } from './codec'
import type { DecodeOptions, SkillCodec } from './codec'
import { canonicalSkill, parseSkill } from './model'
import type { Skill } from './model'

export interface PlainCodecOptions {
  format: string
  /** The path of the file at the root, as `AGENTS.md`. */
  file: string
  /** The name of a skill from the file at the root. */
  name: string
  /** True when a file in a folder applies to that folder. */
  nested: boolean
}

const FOLDER_GLOB = /^((?:[^*?[\]{}/]+\/)*[^*?[\]{}/]+)\/\*\*$/

function folderOf(skill: Skill): string | undefined {
  const [trigger, ...others] = skill.triggers ?? []
  if (!trigger || others.length > 0 || !('glob' in trigger)) return undefined
  return FOLDER_GLOB.exec(trigger.glob)?.[1]
}

/** The folder of a nested file, or undefined for a file at the root. */
function folderOfPath(
  config: PlainCodecOptions,
  fileName: string,
  path: string,
): string | undefined {
  if (!config.nested) return undefined
  const parts = path.split(/[\\/]/).filter(part => part !== '')
  if (baseName(path) !== fileName || parts.length <= 1) return undefined
  return parts.slice(0, -1).join('/')
}

function skillName(config: PlainCodecOptions, folder: string | undefined): string {
  return folder === undefined ? config.name : slugName(`${folder}-${config.name}`)
}

export function plainCodec(config: PlainCodecOptions): SkillCodec<string> {
  const fileName = baseName(config.file)
  return {
    format: config.format,

    encode(skill) {
      const folder = config.nested ? folderOf(skill) : undefined
      const kept: (keyof Skill)[] = folder === undefined ? ['body'] : ['body', 'triggers']
      return {
        value: skill.body,
        lost: lostFields(skill, kept),
        path: folder === undefined ? config.file : `${folder}/${fileName}`,
      }
    },

    decode(text, options: DecodeOptions = {}) {
      const folder = folderOfPath(config, fileName, options.path ?? '')
      const name = options.name ?? skillName(config, folder)
      const description =
        options.description ?? firstLine(text) ?? `The instructions of ${fileName}.`
      const skill: Skill = { name, description, body: text }
      if (folder !== undefined) skill.triggers = [{ glob: `${folder}/**` }]
      return canonicalSkill(parseSkill(skill, fileName))
    },
  }
}

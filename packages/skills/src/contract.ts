// The store contract suite (ADR 0023). It does not depend on a test runner: each case is a
// name and an async function that throws on a failure. With Vitest:
//
//   for (const c of skillStoreContract({ create })) it(c.name, c.run)
import { canonicalSkill } from './model'
import type { Skill } from './model'
import { skillDocument } from './store'
import type { SkillStore } from './store'

export interface StoreContractOptions {
  /** True when the store can change. The write cases run only then. */
  writable: boolean
  /** True when the store keeps versions. The version cases run only then. */
  versions: boolean
  /** Makes a new, empty store that holds the seed skills (version 1 each). */
  create(seed: Skill[]): Promise<SkillStore>
  /** Closes a store after a case. */
  dispose?(store: SkillStore): Promise<void>
}

export interface StoreContractCase {
  name: string
  run(): Promise<void>
}

/** The skills of the suite: every field, files in folders, and Unicode text. */
export const CONTRACT_SKILLS: readonly Skill[] = [
  {
    name: 'alpha',
    description: 'The first skill: every field.',
    license: 'MIT',
    compatibility: 'Any agent',
    metadata: { author: 'foreman' },
    'allowed-tools': 'Read',
    tools: ['read_file'],
    rules: ['be-brief'],
    livery: 'workbench',
    model: { prefer: ['small'], minContextTokens: 1000 },
    triggers: [{ glob: '**/*.md' }, { route: 'docs' }, { keyword: 'alpha' }, { agent: 'a1' }],
    pinned: true,
    body: '# Alpha\n\nDo the alpha task.\n',
    files: { 'notes.md': 'Notes.\n', 'scripts/run.sh': 'echo run\n' },
  },
  { name: 'beta', description: 'The second skill.', body: 'Gruß, café, 日本語 ✓\n' },
  { name: 'gamma-2', description: 'The third skill.', body: '' },
]

function fail(message: string): never {
  throw new Error(`Store contract: ${message}`)
}

function fieldsOf(store: SkillStore, skill: Skill): string {
  const fields = store.capabilities.fields
  if (!fields) return skillDocument(skill)
  const picked: Record<string, unknown> = {}
  for (const field of fields) picked[field] = skill[field]
  return skillDocument(picked as unknown as Skill)
}

function sameFields(store: SkillStore, actual: Skill | undefined, expected: Skill, what: string) {
  if (!actual) fail(`${what}: the store has no skill "${expected.name}"`)
  const a = fieldsOf(store, actual)
  const e = fieldsOf(store, expected)
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`)
}

function equal(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`)
}

async function rejects(action: () => Promise<unknown>, errorName: string, what: string) {
  try {
    await action()
  } catch (error) {
    if (error instanceof Error && error.name === errorName) return
    fail(`${what}: expected ${errorName}, got ${String(error)}`)
  }
  fail(`${what}: expected ${errorName}, but it did not throw`)
}

function isTime(text: string): boolean {
  return !Number.isNaN(Date.parse(text))
}

const WRITE_CASES: [string, (store: SkillStore) => Promise<void>][] = [
  [
    'puts a new skill and gets it',
    async store => {
      const skill: Skill = {
        name: 'delta',
        description: 'New.',
        body: 'D\n',
        files: { 'a.md': 'A' },
      }
      const stored = await store.put(skill)
      sameFields(store, stored.skill, skill, 'put result')
      sameFields(store, (await store.get('delta'))?.skill, skill, 'get after put')
      equal(
        (await store.list()).map(item => item.name),
        ['alpha', 'beta', 'delta', 'gamma-2'],
        'list after put',
      )
    },
  ],
  [
    'replaces a skill, and drops the files that the new skill does not have',
    async store => {
      const first = CONTRACT_SKILLS[0] as Skill
      const next: Skill = { ...first, body: 'Changed.\n', files: { 'notes.md': 'New notes.\n' } }
      const stored = await store.put(next)
      sameFields(store, (await store.get(first.name))?.skill, next, 'get after replace')
      const before = (await store.list()).find(item => item.name === first.name)
      equal(before?.version, stored.version, 'list version after replace')
    },
  ],
  [
    'keeps the version when the content does not change',
    async store => {
      const before = await store.get('beta')
      const again = await store.put(canonicalSkill(CONTRACT_SKILLS[1] as Skill))
      equal(again.version, before?.version, 'version after the same put')
      if (store.versions) equal((await store.versions('beta')).length, 1, 'versions')
    },
  ],
  [
    'refuses a skill that is not valid',
    async store => {
      const bad = { name: 'Bad Name', description: '', body: 1 } as unknown as Skill
      await rejects(() => store.put(bad), 'InvalidSkillError', 'put')
      const escape: Skill = { name: 'evil', description: 'E.', body: '', files: { '../x': 'x' } }
      await rejects(() => store.put(escape), 'InvalidSkillError', 'put with a bad path')
      equal(await store.get('evil'), undefined, 'get after a bad put')
    },
  ],
  [
    'deletes a skill',
    async store => {
      equal(await store.delete('beta'), true, 'delete')
      equal(await store.get('beta'), undefined, 'get after delete')
      equal(
        (await store.list()).map(item => item.name),
        ['alpha', 'gamma-2'],
        'list after delete',
      )
      equal(await store.delete('beta'), false, 'second delete')
      equal(await store.delete('../alpha'), false, 'delete of a bad name')
    },
  ],
  [
    'puts a skill again after a delete',
    async store => {
      await store.delete('gamma-2')
      const skill: Skill = { name: 'gamma-2', description: 'Back.', body: 'Back.\n' }
      await store.put(skill)
      sameFields(store, (await store.get('gamma-2'))?.skill, skill, 'get after put again')
    },
  ],
]

const VERSION_CASES: [string, (store: SkillStore) => Promise<void>][] = [
  [
    'keeps each version, oldest first, and gets one version',
    async store => {
      const versions = store.versions?.bind(store) ?? fail('no versions')
      const first = CONTRACT_SKILLS[2] as Skill
      const second: Skill = { ...first, body: 'Two.\n' }
      const third: Skill = { ...first, body: 'Three.\n', files: { 'x.md': 'X' } }
      const v2 = await store.put(second)
      const v3 = await store.put(third)
      const list = await versions(first.name)
      equal(
        list.map(item => item.version),
        [1, 2, 3],
        'versions',
      )
      equal([v2.version, v3.version], [2, 3], 'put versions')
      for (const item of list) if (!isTime(item.updatedAt)) fail(`updatedAt ${item.updatedAt}`)
      sameFields(store, (await store.get(first.name, { version: 1 }))?.skill, first, 'version 1')
      sameFields(store, (await store.get(first.name, { version: 2 }))?.skill, second, 'version 2')
      sameFields(store, (await store.get(first.name))?.skill, third, 'current')
      equal((await store.get(first.name))?.version, 3, 'current version')
      equal(await store.get(first.name, { version: 9 }), undefined, 'unknown version')
    },
  ],
  [
    'gives no versions for an unknown skill',
    async store => {
      const versions = store.versions?.bind(store) ?? fail('no versions')
      equal(await versions('delta'), [], 'versions')
      equal(await versions('../alpha'), [], 'versions of a bad name')
    },
  ],
]

/** The cases for a store. The write and version cases are only for a store that has them. */
export function skillStoreContract(options: StoreContractOptions): StoreContractCase[] {
  const cases: StoreContractCase[] = []
  const add = (name: string, body: (store: SkillStore) => Promise<void>, seed = CONTRACT_SKILLS) =>
    cases.push({
      name,
      async run() {
        const store = await options.create(seed.map(skill => structuredClone(skill)))
        try {
          await body(store)
        } finally {
          await options.dispose?.(store)
        }
      },
    })

  add(
    'an empty store lists no skill and gets none',
    async store => {
      equal(await store.list(), [], 'list')
      equal(await store.get('alpha'), undefined, 'get')
    },
    [],
  )

  add('lists the skills in name order, with a description, a version and a time', async store => {
    const list = await store.list()
    equal(
      list.map(item => [item.name, item.description]),
      CONTRACT_SKILLS.map(skill => [skill.name, skill.description]),
      'list',
    )
    for (const item of list) {
      if (!Number.isInteger(item.version) || item.version < 1) fail(`version ${item.version}`)
      if (!isTime(item.updatedAt)) fail(`updatedAt ${item.updatedAt}`)
    }
  })

  add('gets each skill with all its fields and files', async store => {
    for (const skill of CONTRACT_SKILLS) {
      const stored = await store.get(skill.name)
      sameFields(store, stored?.skill, skill, `get ${skill.name}`)
      if (stored && !isTime(stored.updatedAt)) fail(`updatedAt ${stored.updatedAt}`)
    }
  })

  add('gets nothing for an unknown name or a name that is not valid', async store => {
    for (const name of ['delta', '../alpha', 'alpha/SKILL.md', 'ALPHA', '', "alpha'; --"]) {
      equal(await store.get(name), undefined, `get ${JSON.stringify(name)}`)
    }
  })

  add(
    'states the capabilities of the options',
    async store => {
      equal(store.capabilities.writable, options.writable, 'capabilities.writable')
      equal(typeof store.versions === 'function', options.versions, 'versions')
    },
    [],
  )
  if (options.writable) for (const [name, body] of WRITE_CASES) add(name, body)
  // The version cases make versions with `put`, so they need a writable store.
  if (options.writable && options.versions) {
    for (const [name, body] of VERSION_CASES) add(name, body)
  }
  if (!options.writable) {
    add('a read-only store refuses put and delete', async store => {
      const skill: Skill = { name: 'delta', description: 'New.', body: '' }
      await rejects(() => store.put(skill), 'ReadOnlyStoreError', 'put')
      await rejects(() => store.delete('alpha'), 'ReadOnlyStoreError', 'delete')
    })
  }
  return cases
}

// The samples of features/skills-and-stores.md, run as tests (ADR 0181).
import { module, test } from 'qunit'
import '@harnessed-ts/should/register'
import { parseSkill, validateSkill } from '@foreman-ts/skills'
import { activateSkills, activeSkillsText, loadSkillRunner, skillIndex } from '@foreman-ts/skills'
import { cursorRule } from '@foreman-ts/skills/cursor'
import { skillStoreContract } from '@foreman-ts/skills/contract'
import { indexedDbSkillStore, memorySkillStore } from '@foreman-ts/store-browser'
import { passes, value } from 'docs-app/tests/helpers/values'

const pdfForms = parseSkill({
  name: 'pdf-forms',
  description: 'Fill PDF forms.',
  body: 'Read the form first.',
  triggers: [{ glob: '*.pdf' }],
})
const skills = [
  parseSkill({
    name: 'billing',
    description: 'Answer billing questions.',
    body: 'Use the ledger.',
  }),
  parseSkill({ name: 'house-style', description: 'Write in the house style.', body: 'Be short.' }),
  pdfForms,
]
const message = 'Fill this form.'
const agent = 'helper'

module('Guide | features/skills-and-stores', function () {
  test('a skill is checked', async function () {
    const skill = parseSkill({ name: 'pdf-forms', description: 'Fill PDF forms.', body: '...' })
    const result = validateSkill({ name: 'Bad Name' })
    await value(() => skill.name).read.should.equal('pdf-forms')
    await value(() => result.ok).read.should.false()
  })

  test('activation gives the index, the text and the load_skill tool', async function () {
    const activations = activateSkills(
      skills,
      { files: ['a.pdf'], route: 'admin.users', message, agent },
      { toggles: { billing: false }, pinned: ['house-style'] },
    )
    const index = skillIndex(activations)
    const text = activeSkillsText(activations)
    const tool = loadSkillRunner(() => activations)
    await value(() => activations.map(a => a.state)).read.should.eql(['off', 'pinned', 'triggered'])
    await value(() => index).read.should.include('pdf-forms')
    await value(() => text).read.should.include('Be short.')
    await value(() => tool.name).read.should.equal('load_skill')
    await value(() => tool.run({ name: 'pdf-forms' })).read.should.include('Read the form first.')
    await value(() => {
      try {
        return tool.run({ name: 'billing' })
      } catch (error) {
        return (error as Error).message
      }
    }).read.should.equal('No skill has the name "billing".')
  })

  test('a codec encodes and decodes a skill', async function () {
    const skill = pdfForms
    const encoded = cursorRule.encode(skill)
    const back = cursorRule.decode(encoded.value, { path: encoded.path })
    await value(() => back.name).read.should.equal('pdf-forms')
    await value(() => encoded.lost).read.should.eql([])
  })

  test('the browser store keeps versions', async function () {
    const browser = await indexedDbSkillStore({ database: 'foreman-skills' })
    await browser.put({ name: 'pdf-forms', description: 'Fill PDF forms.', body: '...' })
    const versions = await browser.versions('pdf-forms')
    await value(() => versions.length).read.should.above(0)
  })
})

module('Guide | features/skills-and-stores | the store contract', function () {
  const create = async (seed: Parameters<typeof memorySkillStore>[0]) => memorySkillStore(seed)
  const it = (name: string, run: () => Promise<void>) => test(name, () => passes(run))
  for (const c of skillStoreContract({ writable: true, versions: true, create })) it(c.name, c.run)
})

import { module, test } from 'qunit'
import { setupApplicationTest } from 'docs-app/tests/helpers'
import { visit } from '@ember/test-helpers'
import { role } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { ForemanHarness } from '@foreman-ts/test-support'
import { a11yAudit } from 'ember-a11y-testing/test-support'

/** Kolay loads the prose of a page after the route. */
const PAGE_TIMEOUT = 15000

/**
 * Every guide page, as `<section>/<page>.md`, from docs-app/app/templates. A new page gets a
 * test when it exists, with no list to edit.
 */
const PAGES = Object.keys(
  import.meta.glob('../../app/templates/**/*.md', { query: '?raw', import: 'default' }),
)
  .map(path => path.replace('../../app/templates/', ''))
  .sort()

/** The first heading of the page, after the prose loads. */
async function pageTitle() {
  const title = ForemanHarness.at(ember(), role('heading', { level: 1 }))
  await title.self.waitFor('visible', { timeout: PAGE_TIMEOUT })
  return title
}

module('Acceptance | guide pages', function (hooks) {
  setupApplicationTest(hooks)

  for (const page of PAGES) {
    test(`${page} renders`, async function () {
      await visit(`/${page}`)
      const title = await pageTitle()
      await title.text.should.not.equal('')
      await ForemanHarness.at(ember(), role('alert')).should.be.absent()
      await a11yAudit()
    })
  }

  test('a page has the header and the footer of the Workbench', async function () {
    await visit('/getting-started/installation.md')
    await pageTitle()
    const search = (name: string) => ForemanHarness.at(ember(), role('link', { name }))
    for (const name of ['Search this site and the Workbench', 'Search all the tools']) {
      await search(name).self.waitFor('visible')
      await search(name).should.not.be.absent()
    }
  })

  test('the guide starts at the introduction', async function () {
    await visit('/')
    const title = await pageTitle()
    await title.text.should.equal('Introduction')
  })
})

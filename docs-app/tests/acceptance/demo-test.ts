import { module, test } from 'qunit'
import { setupApplicationTest } from 'docs-app/tests/helpers'
import { visit } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { role } from '@harnessed-ts/core'
import { ChatHarness, ForemanHarness } from '@foreman-ts/test-support'
import { a11yAudit } from 'ember-a11y-testing/test-support'
import { demoHarness } from 'docs-app/tests/helpers/demo-harness'

module('Acceptance | the demo page', function (hooks) {
  setupApplicationTest(hooks)

  test('/demo shows the demo with no contents of the guide, and passes an axe audit', async function () {
    await visit('/demo')
    const demo = demoHarness()
    await demo.mode.should.equal('replay')
    await new ChatHarness(ember()).state.should.equal('idle')
    await ForemanHarness.at(ember(), role('navigation', { name: 'Guide' })).should.be.absent()
    await a11yAudit()
  })

  // The tests run in the top window, so this is the page itself, not the frame of the site.
  test('/demo on its own page has the header and the footer of the Workbench', async function () {
    await visit('/demo')
    const search = (name: string) => ForemanHarness.at(ember(), role('link', { name }))
    for (const name of ['Search this site and the Workbench', 'Search all the tools']) {
      await search(name).self.waitFor('visible')
      await search(name).should.not.be.absent()
    }
  })
})

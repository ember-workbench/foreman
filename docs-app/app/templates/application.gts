import Component from '@glimmer/component'
import { service } from '@ember/service'
import type RouterService from '@ember/routing/router-service'
import { PageNav } from 'kolay/components'
import WorkbenchFooter from '../components/workbench-footer.gts'
import WorkbenchHeader from '../components/workbench-header.gts'
import { title } from '../titles.ts'

/** The site shows the demo in a frame. The page around the frame has the header and the footer. */
const FRAMED = typeof window !== 'undefined' && window.self !== window.top

/** On phones the contents start collapsed, so the page is not pushed below the fold. */
const WIDE = typeof matchMedia === 'function' && matchMedia('(min-width: 861px)').matches

/**
 * The chrome of the guide: the shared header and footer of the Workbench, and the contents. The
 * demo route has no contents, and in the frame of the site it has no chrome (ADR 0075).
 */
export default class Application extends Component {
  @service declare router: RouterService

  get isDemo(): boolean {
    return this.router.currentRouteName === 'demo'
  }

  get isBare(): boolean {
    return this.isDemo && FRAMED
  }

  <template>
    {{#if this.isBare}}
      {{outlet}}
    {{else}}
      <WorkbenchHeader />
      {{#if this.isDemo}}
        {{outlet}}
      {{else}}
        <div class='guide-layout'>
          <details class='guide-sidebar' open={{WIDE}}>
            <summary>Contents</summary>
            <PageNav aria-label='Guide'>
              <:page as |x|>
                <x.Link>{{title x.page.name}}</x.Link>
              </:page>
              <:collection as |x|>
                {{title x.collection.name}}
              </:collection>
            </PageNav>
          </details>

          <main class='guide-main'>
            {{outlet}}
          </main>
        </div>
      {{/if}}
      <WorkbenchFooter />
    {{/if}}
  </template>
}

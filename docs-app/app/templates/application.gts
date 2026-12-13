import Component from '@glimmer/component'
import { service } from '@ember/service'
import type RouterService from '@ember/routing/router-service'
import { PageNav } from 'kolay/components'
import { title } from '../titles.ts'

const SITE = 'https://joegaudet.com/foreman/'

/** On phones the contents start collapsed, so the page is not pushed below the fold. */
const WIDE = typeof matchMedia === 'function' && matchMedia('(min-width: 861px)').matches

/**
 * The chrome of the guide: header, contents and footer. The demo route has no chrome, because
 * the site shows it in a frame (ADR 0075).
 */
export default class Application extends Component {
  @service declare router: RouterService

  get isDemo(): boolean {
    return this.router.currentRouteName === 'demo'
  }

  <template>
    {{#if this.isDemo}}
      {{outlet}}
    {{else}}
      <header class='guide-header'>
        <a class='guide-brand' href={{SITE}}>
          <img src='{{this.logo}}' alt='' width='28' height='28' />
          <strong>Foreman</strong>
          <span class='guide-tag'>Guide</span>
        </a>
        <nav aria-label='Site'>
          <a href={{SITE}}>Home</a>
          <a href='{{SITE}}stories/'>Stories</a>
          <a href='https://github.com/ember-workbench/foreman'>GitHub</a>
        </nav>
      </header>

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

      <footer class='guide-footer'>
        <p>
          Foreman is part of
          <a href='https://joegaudet.com/ember-workbench/'>Ember Workbench</a>. MIT licence.
        </p>
      </footer>
    {{/if}}
  </template>

  /** The Foreman gem, from the public folder of the guide. */
  get logo(): string {
    return `${import.meta.env.BASE_URL}logo.svg`
  }
}

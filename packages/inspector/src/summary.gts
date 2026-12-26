// <InspectorSummary>: the values of the session at the top of the inspector. The state, the
// mode and the holder come from the session machine. The totals add the usage and the cost of
// all the turns.
import Component from '@glimmer/component'
import { cached } from '@glimmer/tracking'
import type { ChatSession } from '@foreman-ts/ember'
import type { InspectorTrace } from './trace.ts'
import { totalsView } from './views.ts'

export interface InspectorSummarySignature {
  Args: {
    session: ChatSession
    trace?: InspectorTrace
  }
  Element: HTMLElement
}

export default class InspectorSummary extends Component<InspectorSummarySignature> {
  @cached
  get totals() {
    return totalsView(this.args.session, this.args.trace)
  }

  get holder(): string {
    const holder = this.args.session.holder
    return holder === null ? 'Nobody' : this.args.session.nameOf(holder)
  }

  <template>
    <dl class='foreman-inspector-stats' data-test-foreman-inspector-summary ...attributes>
      <div>
        <dt>Session</dt>
        <dd data-test-foreman-inspector-cell data-name='state'>{{@session.state}}</dd>
      </div>
      <div>
        <dt>Mode</dt>
        <dd data-test-foreman-inspector-cell data-name='mode'>{{@session.mode}}</dd>
      </div>
      <div>
        <dt>Holder</dt>
        <dd data-test-foreman-inspector-cell data-name='holder'>{{this.holder}}</dd>
      </div>
      <div>
        <dt>Turns</dt>
        <dd data-test-foreman-inspector-cell data-name='turns'>{{this.totals.turns}}</dd>
      </div>
      <div>
        <dt>Tokens</dt>
        <dd data-test-foreman-inspector-cell data-name='tokens'>{{this.totals.tokens}}</dd>
      </div>
      <div>
        <dt>Cache</dt>
        <dd data-test-foreman-inspector-cell data-name='cache'>{{this.totals.cacheDetail}}</dd>
      </div>
      <div>
        <dt>Cost</dt>
        <dd data-test-foreman-inspector-cell data-name='cost'>{{this.totals.cost}}</dd>
      </div>
    </dl>
  </template>
}

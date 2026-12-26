// <InspectorTurns>: the table of the turns of the session, with the tokens, the cache reads,
// the cost and the latency of each turn, and a total row. A button opens a turn.
import Component from '@glimmer/component'
import { cached } from '@glimmer/tracking'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { modifier } from 'ember-modifier'
import { Badge, Button, Table } from '@ember-joinery/ember'
import type { ChatSession } from '@foreman-ts/ember'
import type { InspectorTrace } from './trace.ts'
import { totalsView, turnView } from './views.ts'

export interface InspectorTurnsSignature {
  Args: {
    session: ChatSession
    trace?: InspectorTrace
    /** Opens a turn. */
    onSelect?: (turnId: string) => void
    /** The turn whose button gets the focus when the table shows (after `All turns`). */
    focusTurn?: string | null
  }
  Element: HTMLElement
}

/** Gives the focus to the element when `focus` is true and the element is new. */
const focusIf = modifier((element: HTMLElement, [focus]: [boolean]) => {
  if (focus) element.focus()
})

const is = (a: unknown, b: unknown): boolean => a === b

export default class InspectorTurns extends Component<InspectorTurnsSignature> {
  @cached
  get turns() {
    return this.args.session.turns.map((turn, index) =>
      turnView(this.args.session, turn, index, this.args.trace),
    )
  }

  @cached
  get totals() {
    return totalsView(this.args.session, this.args.trace)
  }

  select = (turnId: string): void => {
    this.args.onSelect?.(turnId)
  }

  <template>
    <section
      class='foreman-inspector-section'
      aria-label='Turns'
      data-test-foreman-inspector-turns
      ...attributes
    >
      {{#if this.turns.length}}
        <Table as |t|>
          <t.Caption>The turns of the session, the oldest first.</t.Caption>
          <t.Header>
            <t.Row>
              <t.Head>Turn</t.Head>
              <t.Head>Author</t.Head>
              <t.Head>State</t.Head>
              <t.Head>Tokens</t.Head>
              <t.Head>Cache</t.Head>
              <t.Head>Cost</t.Head>
              <t.Head>Latency</t.Head>
            </t.Row>
          </t.Header>
          <t.Body>
            {{#each this.turns key='id' as |turn|}}
              <t.Row data-test-foreman-inspector-row>
                <t.Cell data-test-foreman-inspector-cell data-name='turn'>
                  <Button
                    @variant='link'
                    @size='sm'
                    aria-label='Open turn {{turn.number}}'
                    {{on 'click' (fn this.select turn.id)}}
                    {{focusIf (is turn.id @focusTurn)}}
                  >{{turn.number}}</Button>
                </t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='author'>{{turn.author}}</t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='state'>
                  <Badge @variant='outline'>{{turn.state}}</Badge>
                </t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='tokens'>{{turn.tokens}}</t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='cache'>{{turn.cache}}</t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='cost'>{{turn.cost}}</t.Cell>
                <t.Cell
                  data-test-foreman-inspector-cell
                  data-name='latency'
                >{{turn.latency}}</t.Cell>
              </t.Row>
            {{/each}}
          </t.Body>
          <t.Footer data-test-foreman-inspector-fields>
            <t.Row>
              <t.Cell colspan='3' data-test-foreman-inspector-cell data-name='label'>Total</t.Cell>
              <t.Cell
                data-test-foreman-inspector-cell
                data-name='tokens'
              >{{this.totals.tokens}}</t.Cell>
              <t.Cell
                data-test-foreman-inspector-cell
                data-name='cache'
              >{{this.totals.cache}}</t.Cell>
              <t.Cell
                data-test-foreman-inspector-cell
                data-name='cost'
              >{{this.totals.cost}}</t.Cell>
              <t.Cell
                data-test-foreman-inspector-cell
                data-name='latency'
              >{{this.totals.latency}}</t.Cell>
            </t.Row>
          </t.Footer>
        </Table>
      {{else}}
        <p class='foreman-inspector-muted' data-test-foreman-inspector-empty>
          The session has no turns.
        </p>
      {{/if}}
    </section>
  </template>
}

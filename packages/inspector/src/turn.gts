// <InspectorTurn>: one turn. It shows the author, the state from the turn machine, the usage,
// the cache, the cost, the times, the prompt, the text and the tool calls of the turn.
import Component from '@glimmer/component'
import { cached } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { guidFor } from '@ember/object/internals'
import { modifier } from 'ember-modifier'
import { Badge, Button, Table } from '@ember-joinery/ember'
import type { ChatSession, ChatTurn } from '@foreman-ts/ember'
import type { InspectorTrace } from './trace.ts'
import { turnView } from './views.ts'

export interface InspectorTurnSignature {
  Args: {
    session: ChatSession
    turn: ChatTurn
    trace?: InspectorTrace
    /** Goes back to the list of the turns. */
    onBack?: () => void
  }
  Element: HTMLElement
}

/** The heading gets the focus when the turn shows, so a keyboard user stays in the panel. */
const focusOnInsert = modifier((element: HTMLElement) => {
  element.focus()
})

export default class InspectorTurn extends Component<InspectorTurnSignature> {
  id = guidFor(this)

  /** Each field of the template reads it, so it is made one time for each change. */
  @cached
  get view() {
    const index = this.args.session.turns.indexOf(this.args.turn)
    return turnView(this.args.session, this.args.turn, index, this.args.trace)
  }

  get titleId(): string {
    return `${this.id}-title`
  }

  back = (): void => {
    this.args.onBack?.()
  }

  <template>
    <section
      class='foreman-inspector-section'
      aria-labelledby={{this.titleId}}
      data-state={{@turn.state}}
      data-test-foreman-inspector-turn
      ...attributes
    >
      <div class='foreman-inspector-bar'>
        <Button @variant='outline' @size='sm' {{on 'click' this.back}}>All turns</Button>
        <h3
          id={{this.titleId}}
          class='foreman-inspector-title'
          tabindex='-1'
          data-test-foreman-inspector-turn-title
          {{focusOnInsert}}
        >Turn {{this.view.number}}: {{this.view.author}}</h3>
      </div>
      <dl class='foreman-inspector-stats' data-test-foreman-inspector-fields>
        <div>
          <dt>Id</dt>
          <dd data-test-foreman-inspector-cell data-name='id'>{{this.view.id}}</dd>
        </div>
        <div>
          <dt>Author</dt>
          <dd data-test-foreman-inspector-cell data-name='author'>{{this.view.authorDetail}}</dd>
        </div>
        <div>
          <dt>State</dt>
          <dd data-test-foreman-inspector-cell data-name='state'>{{this.view.state}}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd data-test-foreman-inspector-cell data-name='started'>{{this.view.started}}</dd>
        </div>
        <div>
          <dt>Latency</dt>
          <dd data-test-foreman-inspector-cell data-name='latency'>{{this.view.latency}}</dd>
        </div>
        <div>
          <dt>First token</dt>
          <dd data-test-foreman-inspector-cell data-name='firstToken'>{{this.view.firstToken}}</dd>
        </div>
        <div>
          <dt>Input tokens</dt>
          <dd
            data-test-foreman-inspector-cell
            data-name='inputTokens'
          >{{this.view.inputTokens}}</dd>
        </div>
        <div>
          <dt>Output tokens</dt>
          <dd
            data-test-foreman-inspector-cell
            data-name='outputTokens'
          >{{this.view.outputTokens}}</dd>
        </div>
        <div>
          <dt>Cache reads</dt>
          <dd data-test-foreman-inspector-cell data-name='cacheRead'>{{this.view.cacheRead}}</dd>
        </div>
        <div>
          <dt>Cache writes</dt>
          <dd data-test-foreman-inspector-cell data-name='cacheWrite'>{{this.view.cacheWrite}}</dd>
        </div>
        <div>
          <dt>Cache hits</dt>
          <dd
            data-test-foreman-inspector-cell
            data-name='cacheHitRate'
          >{{this.view.cacheHitRate}}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd data-test-foreman-inspector-cell data-name='cost'>{{this.view.cost}}</dd>
        </div>
      </dl>
      {{#if this.view.error}}
        <p class='foreman-inspector-error' data-test-foreman-inspector-turn-error>
          {{this.view.error}}
        </p>
      {{/if}}
      <h4 class='foreman-inspector-subtitle'>Prompt</h4>
      <p class='foreman-inspector-muted'>
        The messages of the history before the turn. The server adds the system prompt, the skills
        and the tools.
      </p>
      {{#if this.view.prompt.length}}
        <ol class='foreman-inspector-prompt' data-test-foreman-inspector-prompt>
          {{#each this.view.prompt key='id' as |message|}}
            <li data-test-foreman-inspector-prompt-message>
              <strong>{{message.author}}:</strong>
              <span class='foreman-inspector-code'>{{message.text}}</span>
            </li>
          {{/each}}
        </ol>
      {{else}}
        <p class='foreman-inspector-muted' data-test-foreman-inspector-prompt>
          This client does not have the prompt of this turn.
        </p>
      {{/if}}
      <h4 class='foreman-inspector-subtitle'>Text</h4>
      {{#if this.view.output}}
        <pre
          class='foreman-inspector-code'
          data-test-foreman-inspector-output
        >{{this.view.output}}</pre>
      {{else}}
        <p class='foreman-inspector-muted' data-test-foreman-inspector-output>
          The agent wrote no text.
        </p>
      {{/if}}
      <h4 class='foreman-inspector-subtitle'>Tool calls</h4>
      {{#if this.view.toolCalls.length}}
        <Table as |t|>
          <t.Header>
            <t.Row>
              <t.Head>Id</t.Head>
              <t.Head>Name</t.Head>
              <t.Head>State</t.Head>
              <t.Head>Latency</t.Head>
            </t.Row>
          </t.Header>
          <t.Body>
            {{#each this.view.toolCalls key='id' as |call|}}
              <t.Row data-test-foreman-inspector-row>
                <t.Cell data-test-foreman-inspector-cell data-name='id'>{{call.id}}</t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='name'>
                  <code>{{call.name}}</code>
                </t.Cell>
                <t.Cell data-test-foreman-inspector-cell data-name='state'>
                  <Badge @variant='outline'>{{call.state}}</Badge>
                </t.Cell>
                <t.Cell
                  data-test-foreman-inspector-cell
                  data-name='latency'
                >{{call.latency}}</t.Cell>
              </t.Row>
            {{/each}}
          </t.Body>
        </Table>
      {{else}}
        <p class='foreman-inspector-muted'>This turn has no tool calls.</p>
      {{/if}}
    </section>
  </template>
}

// Renders the text of a message as Marquetry markdown (ADR 0032). The parser of
// `@ember-marquetry/markdown` gives a tree with no HTML, and a URL that is not safe stays text.
// This component makes each node from data, with the Joinery tokens.
import Component from '@glimmer/component'
import { cached } from '@glimmer/tracking'
import { htmlSafe } from '@ember/template'
import type { TOC } from '@ember/component/template-only'
import { markdownBlocks } from './markdown-view.ts'
import type { BlockView, InlineView } from './markdown-view.ts'

const is = (a: string, b: string): boolean => a === b

interface InlinesSignature {
  Args: { nodes: InlineView[] }
}

// The template refers to its own constant: the scope of a template reads it when it renders.
const Inlines: TOC<InlinesSignature> = <template>
  {{~#each @nodes key='@index' as |node|~}}
    {{~#if (is node.kind 'text')}}{{node.text}}
    {{~else if (is node.kind 'strong')~}}
      <strong data-test-foreman-strong><Inlines @nodes={{node.children}} /></strong>
    {{~else if (is node.kind 'emphasis')~}}
      <em><Inlines @nodes={{node.children}} /></em>
    {{~else if (is node.kind 'delete')~}}
      <del><Inlines @nodes={{node.children}} /></del>
    {{~else if (is node.kind 'code')~}}
      <code class='foreman-inline-code'>{{node.text}}</code>
    {{~else if (is node.kind 'link')~}}
      <a
        class='foreman-link'
        href={{node.href}}
        rel='noopener noreferrer nofollow'
        target='_blank'
        data-test-foreman-link
      ><Inlines @nodes={{node.children}} /></a>
    {{~else if (is node.kind 'image')~}}
      <img class='foreman-image' src={{node.src}} alt={{node.text}} />
    {{~else if (is node.kind 'break')~}}
      <br />
    {{~/if~}}
  {{~/each~}}
</template>

interface BlocksSignature {
  Args: { blocks: BlockView[] }
}

const alignOf = (align: (string | null)[], index: number): string =>
  align[index] === 'end' ? 'right' : align[index] === 'center' ? 'center' : 'left'
// The value comes from three fixed words, so it is safe to bind.
const alignStyle = (align: (string | null)[], index: number) =>
  htmlSafe(`text-align: ${alignOf(align, index)}`)

const Blocks: TOC<BlocksSignature> = <template>
  {{#each @blocks key='@index' as |block|}}
    {{#if (is block.kind 'paragraph')}}
      <p class='foreman-p' data-test-foreman-block='paragraph'><Inlines
          @nodes={{block.inlines}}
        /></p>
    {{else if (is block.kind 'heading')}}
      <p
        class='foreman-heading foreman-heading-{{block.level}}'
        role='heading'
        aria-level={{block.level}}
        data-test-foreman-block='heading'
      ><Inlines @nodes={{block.inlines}} /></p>
    {{else if (is block.kind 'code')}}
      <pre class='foreman-code' data-lang={{block.lang}} data-test-foreman-block='code'><code
          data-test-foreman-code
        >{{block.text}}</code></pre>
    {{else if (is block.kind 'list')}}
      {{#if block.ordered}}
        <ol class='foreman-list' start={{block.start}} data-test-foreman-block='list'>
          {{#each block.items key='@index' as |item|}}<li><Blocks @blocks={{item}} /></li>{{/each}}
        </ol>
      {{else}}
        <ul class='foreman-list' data-test-foreman-block='list'>
          {{#each block.items key='@index' as |item|}}<li><Blocks @blocks={{item}} /></li>{{/each}}
        </ul>
      {{/if}}
    {{else if (is block.kind 'blockquote')}}
      <blockquote class='foreman-quote' data-test-foreman-block='blockquote'>
        <Blocks @blocks={{block.children}} />
      </blockquote>
    {{else if (is block.kind 'rule')}}
      <hr class='foreman-rule' data-test-foreman-block='rule' />
    {{else if (is block.kind 'table')}}
      <table class='foreman-table' data-test-foreman-block='table'>
        <thead>
          <tr>
            {{#each block.head key='@index' as |cell index|}}
              <th style={{alignStyle block.align index}}><Inlines @nodes={{cell}} /></th>
            {{/each}}
          </tr>
        </thead>
        <tbody>
          {{#each block.rows key='@index' as |row|}}
            <tr>
              {{#each row key='@index' as |cell index|}}
                <td style={{alignStyle block.align index}}><Inlines @nodes={{cell}} /></td>
              {{/each}}
            </tr>
          {{/each}}
        </tbody>
      </table>
    {{/if}}
  {{/each}}
</template>

export interface MarkdownSignature {
  Args: {
    /** The markdown text. */
    text: string
  }
  Element: HTMLDivElement
}

/** The markdown of one text part. */
export default class Markdown extends Component<MarkdownSignature> {
  /** The blocks. The parse runs again only when the text changes. */
  @cached
  get blocks(): BlockView[] {
    return markdownBlocks(this.args.text)
  }

  <template>
    <div class='foreman-markdown' data-test-foreman-markdown ...attributes>
      <Blocks @blocks={{this.blocks}} />
    </div>
  </template>
}

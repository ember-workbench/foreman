// <Foreman::Turn>: one turn. It shows the author and the persona, the status from the turn
// machine, the messages (markdown, gen-UI, file, thinking and tool-result parts), the tool
// calls, the human steps and the cost (ADR 0185).
import Component from '@glimmer/component'
import { modifier } from 'ember-modifier'
import { Avatar, Badge, Message } from '@ember-joinery/ember'
import type { BadgeVariant } from '@ember-joinery/ember'
import { Render } from '@ember-marquetry/ember'
import type { RenderCatalog, Registry } from '@ember-marquetry/ember'
import { catalog as joineryCatalog, registry as joineryRegistry } from '@ember-marquetry/joinery'
import type { JsonValue, MessagePart, TurnState } from '@foreman-ts/protocol'
import Approval from './approval.gts'
import { formatCost, formatJson, formatTokens } from './format.ts'
import Markdown from './markdown.gts'
import { toSpec } from './spec.ts'
import ToolCall from './tool-call.gts'
import type { ChatApproval, ChatPersona, ChatTurn } from './session.ts'

const LABELS: Record<TurnState, string> = {
  pending: 'Waiting',
  streaming: 'Writing',
  awaitingTool: 'Running tools',
  awaitingHuman: 'Waiting for you',
  done: 'Done',
  error: 'Failed',
  cancelled: 'Stopped',
}

const VARIANTS: Record<TurnState, BadgeVariant> = {
  pending: 'outline',
  streaming: 'secondary',
  awaitingTool: 'secondary',
  awaitingHuman: 'default',
  done: 'outline',
  error: 'outline',
  cancelled: 'outline',
}

/** A view of a message part with all the fields that the template reads. */
interface PartView {
  kind: MessagePart['type']
  text: string
  spec: ReturnType<typeof toSpec>
  name: string
  url: string
}

function partView(part: MessagePart): PartView {
  const view: PartView = { kind: part.type, text: '', spec: null, name: '', url: '' }
  if (part.type === 'text' || part.type === 'thinking') view.text = part.text
  else if (part.type === 'tool-result')
    view.text = typeof part.error === 'string' ? part.error : formatJson(part.result)
  else if (part.type === 'ui') view.spec = toSpec(part.spec)
  else if (part.type === 'file') {
    view.name = part.name
    view.url = part.url
  }
  return view
}

/** A CSS color of a persona. Other characters make it invalid, so it cannot add a rule. */
const SAFE_COLOR = /^[#\w\s(),.%-]+$/

const is = (a: string, b: string): boolean => a === b

/** The two first letters of the name, for the avatar fallback. */
const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map(word => word.charAt(0).toUpperCase())
    .join('')

/**
 * Sets `--foreman-accent` on the element through the CSSOM. A strict Content Security Policy
 * refuses a `style` attribute, but not a CSSOM write, so the turn binds no `style` (ADR 0146).
 */
const accentProperty = modifier((element: HTMLElement, [accent]: [string | undefined]) => {
  if (accent === undefined) element.style.removeProperty('--foreman-accent')
  else element.style.setProperty('--foreman-accent', accent)
})

export interface TurnSignature {
  Args: {
    turn: ChatTurn
    /** The persona of the author: name, avatar and accent. */
    persona: ChatPersona
    /** Sends the answer of a human step. */
    onAnswer?: (approval: ChatApproval, answer: JsonValue) => void
    /** The Marquetry catalog of the gen-UI parts. The default is the Joinery catalog. */
    catalog?: RenderCatalog
    /** The Marquetry registry of the gen-UI parts. The default is the Joinery registry. */
    registry?: Registry
  }
  Element: HTMLElement
}

export default class Turn extends Component<TurnSignature> {
  get label(): string {
    return LABELS[this.args.turn.state]
  }

  get variant(): BadgeVariant {
    return VARIANTS[this.args.turn.state]
  }

  get isUser(): boolean {
    return this.args.turn.author === 'user'
  }

  get sideClass(): string {
    return this.isUser ? 'foreman-turn-user' : 'foreman-turn-agent'
  }

  get align(): 'end' | 'start' {
    return this.isUser ? 'end' : 'start'
  }

  /**
   * The views of the parts. A `tool-result` part of a tool call of the turn does not show,
   * because `<ToolCall>` shows that result.
   */
  get parts(): PartView[] {
    const calls = new Set(this.args.turn.toolCalls.map(call => call.id))
    return this.args.turn.messages.flatMap(message =>
      message.parts
        .filter(part => part.type !== 'tool-result' || !calls.has(part.toolCall))
        .map(partView),
    )
  }

  get accent(): string | undefined {
    const accent = this.args.persona.accent
    return accent !== undefined && SAFE_COLOR.test(accent) ? accent : undefined
  }

  get cost(): string | null {
    const { costUsd, usage } = this.args.turn
    if (costUsd === null && usage === null) return null
    const parts = [formatCost(costUsd ?? 0)]
    if (usage !== null) parts.push(formatTokens(usage))
    return parts.join(', ')
  }

  get catalog(): RenderCatalog {
    return this.args.catalog ?? joineryCatalog
  }

  get registry(): Registry {
    return this.args.registry ?? joineryRegistry
  }

  answer = (approval: ChatApproval, answer: JsonValue): void => {
    this.args.onAnswer?.(approval, answer)
  }

  <template>
    <article
      class='foreman-turn {{this.sideClass}}'
      aria-label='{{@persona.name}}: {{this.label}}'
      {{accentProperty this.accent}}
      data-state={{@turn.state}}
      data-author={{@turn.author}}
      data-accent={{this.accent}}
      data-test-foreman-turn
      ...attributes
    >
      <Message @align={{this.align}} as |m|>
        <m.Avatar>
          <Avatar @src={{@persona.avatar}} as |a|>
            {{#if @persona.avatar}}
              <a.Image @src={{@persona.avatar}} alt={{@persona.name}} />
            {{/if}}
            <a.Fallback>{{initials @persona.name}}</a.Fallback>
          </Avatar>
        </m.Avatar>
        <m.Content>
          <m.Header>
            <span class='foreman-turn-author' data-test-foreman-turn-author>{{@persona.name}}</span>
            <Badge @variant={{this.variant}} data-test-foreman-turn-status>{{this.label}}</Badge>
          </m.Header>
          <div class='foreman-turn-body' data-test-foreman-turn-body>
            {{#each this.parts key='@index' as |part|}}
              {{#if (is part.kind 'text')}}
                <Markdown @text={{part.text}} />
              {{else if (is part.kind 'ui')}}
                {{#if part.spec}}
                  <div class='foreman-ui' data-test-foreman-ui>
                    <Render
                      @spec={{part.spec}}
                      @catalog={{this.catalog}}
                      @registry={{this.registry}}
                    />
                  </div>
                {{/if}}
              {{else if (is part.kind 'thinking')}}
                <details class='foreman-thinking' data-test-foreman-thinking>
                  <summary data-test-foreman-thinking-toggle>Thinking</summary>
                  <p class='foreman-thinking-text' data-test-foreman-thinking-text>{{part.text}}</p>
                </details>
              {{else if (is part.kind 'tool-result')}}
                <pre class='foreman-code' data-test-foreman-tool-result-part>{{part.text}}</pre>
              {{else if (is part.kind 'file')}}
                <a
                  class='foreman-file'
                  href={{part.url}}
                  rel='noopener noreferrer'
                  target='_blank'
                  data-test-foreman-file
                >{{part.name}}</a>
              {{/if}}
            {{/each}}
          </div>
          {{#each @turn.toolCalls as |call|}}
            <ToolCall @call={{call}} />
          {{/each}}
          {{#each @turn.approvals as |approval|}}
            <Approval @approval={{approval}} @onAnswer={{this.answer}} />
          {{/each}}
          {{#if @turn.error}}
            <p class='foreman-error' role='alert' data-test-foreman-turn-error>{{@turn.error}}</p>
          {{/if}}
          {{#if this.cost}}
            <m.Footer>
              <span class='foreman-muted' data-test-foreman-turn-cost>{{this.cost}}</span>
            </m.Footer>
          {{/if}}
        </m.Content>
      </Message>
    </article>
  </template>
}

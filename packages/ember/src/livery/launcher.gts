// <Launcher>: the embeddable shell of a chat (ADR 0006). A bubble and a side panel have a
// trigger that opens and closes the panel. A full page and an inline launcher always show the
// panel. The launcher machine (ADR 0038) holds the state. The launcher yields its content, so
// any chat goes in it.
import Component from '@glimmer/component'
import { on } from '@ember/modifier'
import { hash } from '@ember/helper'
import { guidFor } from '@ember/object/internals'
import type Owner from '@ember/owner'
import { modifier } from 'ember-modifier'
import { Button, Card, Icon } from '@ember-joinery/ember'
import type { IconNode } from '@ember-joinery/ember'
import { machine } from '@switchyard-ts/ember'
import type { LauncherMode, LauncherOptions } from '@foreman-ts/livery'
import { LauncherMachine, LauncherStates } from './launcher-machine.ts'
import { LAUNCHER_CSS } from './launcher-styles.ts'
import { styleSheet } from './style-sheet.ts'

// The two icons, in the format of `lucide` (ISC license): `message-circle` and `x`.
const CHAT_ICON: IconNode = [['path', { d: 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z' }]]
const CLOSE_ICON: IconNode = [
  ['path', { d: 'M18 6 6 18' }],
  ['path', { d: 'm6 6 12 12' }],
]

/** What a launcher yields to its block. */
export interface LauncherYield {
  /** The state of the launcher machine: `closed`, `open` or `embedded`. */
  state: string
  mode: LauncherMode
  open: () => void
  close: () => void
  toggle: () => void
}

export interface LauncherSignature {
  Args: {
    /** The launcher options of a livery (`mode`, `logo`, `header`). The arguments below win. */
    options?: LauncherOptions
    /** Default `bubble`. The launcher reads it when it starts. */
    mode?: LauncherMode
    /** The URL of a logo for the header. */
    logo?: string
    /** The header text. It is also the name of the trigger. Default `Chat`. */
    header?: string
    /** Open a bubble or a side panel at the start. */
    startOpen?: boolean
    /** The nonce of a strict Content Security Policy, for the style element of the layout. */
    nonce?: string
  }
  Blocks: { default: [LauncherYield] }
  Element: HTMLDivElement
}

export default class Launcher extends Component<LauncherSignature> {
  launcher: LauncherMachine
  id = guidFor(this)
  panel: HTMLElement | undefined
  trigger: HTMLElement | undefined

  constructor(owner: Owner, args: LauncherSignature['Args']) {
    super(owner, args)
    const launcher = new LauncherMachine()
    launcher.mode = args.mode ?? args.options?.mode ?? 'bubble'
    launcher.startOpen = args.startOpen === true
    this.launcher = machine(this, launcher)
  }

  get mode(): LauncherMode {
    return this.launcher.mode
  }

  get header(): string {
    return this.args.header ?? this.args.options?.header ?? 'Chat'
  }

  get logo(): string | undefined {
    return this.args.logo ?? this.args.options?.logo
  }

  get state(): string {
    return this.launcher.state.value
  }

  get isEmbedded(): boolean {
    return this.launcher.matches(LauncherStates.Embedded)
  }

  get isOpen(): boolean {
    return this.launcher.matches(LauncherStates.Open)
  }

  get isHidden(): boolean {
    return this.launcher.matches(LauncherStates.Closed)
  }

  get triggerSize(): 'icon-lg' | 'default' {
    return isBubble(this.mode) ? 'icon-lg' : 'default'
  }

  get expanded(): 'true' | 'false' {
    return this.isOpen ? 'true' : 'false'
  }

  get panelRole(): string {
    return this.isEmbedded ? 'region' : 'dialog'
  }

  get titleId(): string {
    return `${this.id}-title`
  }

  get panelId(): string {
    return `${this.id}-panel`
  }

  registerPanel = modifier((element: HTMLElement) => {
    this.panel = element
  })

  registerTrigger = modifier((element: HTMLElement) => {
    this.trigger = element
  })

  /** The state that the DOM showed last. The focus modifier compares it with the new state. */
  private shownState: string | undefined

  /**
   * Moves the focus after the DOM shows a new state. When the panel opens, the focus goes to
   * an element with `autofocus`, or to the panel. When it closes, the focus goes back to the
   * trigger. The first state (also `startOpen`) does not move the focus.
   */
  moveFocus = modifier((_element: HTMLElement, [state]: [string]) => {
    const previous = this.shownState
    this.shownState = state
    if (previous === 'closed' && state === 'open') {
      const panel = this.panel
      const target = panel?.querySelector<HTMLElement>('[autofocus]') ?? panel
      target?.focus()
    } else if (previous === 'open' && state === 'closed') {
      this.trigger?.focus()
    }
  })

  open = () => {
    if (this.launcher.can['open']) this.launcher.open()
  }

  close = () => {
    if (this.launcher.can['close']) this.launcher.close()
  }

  toggle = () => {
    if (this.isOpen) this.close()
    else this.open()
  }

  onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !this.isOpen) return
    event.preventDefault()
    this.close()
  }

  <template>
    <div
      class='foreman-launcher'
      data-test-launcher
      data-state={{this.state}}
      data-mode={{this.mode}}
      {{styleSheet LAUNCHER_CSS nonce=@nonce testId='launcher-style'}}
      {{this.moveFocus this.state}}
      ...attributes
    >
      <Card
        @as='section'
        class='foreman-launcher__panel'
        id={{this.panelId}}
        role={{this.panelRole}}
        aria-labelledby={{this.titleId}}
        tabindex='-1'
        hidden={{this.isHidden}}
        data-test-launcher-panel
        {{this.registerPanel}}
        {{on 'keydown' this.onKeydown}}
        as |c|
      >
        <c.Header class='foreman-launcher__header'>
          <c.Title @as='h2' class='foreman-launcher__title' id={{this.titleId}}>
            {{#if this.logo}}
              <img
                class='foreman-launcher__logo'
                src={{this.logo}}
                alt=''
                data-test-launcher-logo
              />
            {{/if}}
            <span data-test-launcher-title>{{this.header}}</span>
          </c.Title>
          {{#unless this.isEmbedded}}
            <c.Action>
              <Button
                @variant='ghost'
                @size='icon-sm'
                type='button'
                aria-label='Close'
                data-test-launcher-close
                {{on 'click' this.close}}
              >
                <Icon @icon={{CLOSE_ICON}} />
              </Button>
            </c.Action>
          {{/unless}}
        </c.Header>
        <c.Content class='foreman-launcher__content' data-test-launcher-content>
          {{yield
            (hash
              state=this.state mode=this.mode open=this.open close=this.close toggle=this.toggle
            )
          }}
        </c.Content>
      </Card>
      {{#unless this.isEmbedded}}
        <Button
          class='foreman-launcher__trigger'
          @size={{this.triggerSize}}
          type='button'
          aria-label={{this.header}}
          aria-expanded={{this.expanded}}
          aria-controls={{this.panelId}}
          data-test-launcher-trigger
          {{this.registerTrigger}}
          {{on 'click' this.toggle}}
        >
          {{#if this.isOpen}}
            <Icon @icon={{CLOSE_ICON}} />
          {{else}}
            <Icon @icon={{CHAT_ICON}} />
          {{/if}}
          {{#unless (isBubble this.mode)}}
            <span>{{this.header}}</span>
          {{/unless}}
        </Button>
      {{/unless}}
    </div>
  </template>
}

function isBubble(mode: LauncherMode): boolean {
  return mode === 'bubble'
}

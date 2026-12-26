// <Foreman::Chat>: the full chat. It shows the thread, the turn bar and the composer, and beside
// them the people, the agents and the skills. With a block, it yields each part, so the host
// makes its own layout. It shows the notifications of the session as toasts (ADR 0033).
import Component from '@glimmer/component'
import { hash } from '@ember/helper'
import { modifier } from 'ember-modifier'
import { toastsFor } from '@ember-joinery/ember'
import { ToastBridge } from '@dovetail-ts/notifications'
import type { ToastBridgeSignature, ToastSink } from '@dovetail-ts/notifications'
import type { RenderCatalog, Registry } from '@ember-marquetry/ember'
import type { WithBoundArgs } from '@glint/template'
import AgentPicker from './agent-picker.gts'
import Composer from './composer.gts'
import Presence from './presence.gts'
import SkillsPanel from './skills-panel.gts'
import Thread from './thread.gts'
import TurnBar from './turn-bar.gts'
import type { ChatNotice, ChatSession } from './session.ts'

/** The parts that `<Foreman::Chat>` yields, each with the session. */
export interface ChatParts {
  Thread: WithBoundArgs<typeof Thread, 'session'>
  Composer: WithBoundArgs<typeof Composer, 'session'>
  TurnBar: WithBoundArgs<typeof TurnBar, 'session'>
  AgentPicker: WithBoundArgs<typeof AgentPicker, 'session'>
  SkillsPanel: WithBoundArgs<typeof SkillsPanel, 'session'>
  Presence: WithBoundArgs<typeof Presence, 'session'>
  session: ChatSession
  /** The message of the last command that the server refused, or null (`session.commandError`). */
  commandError: string | null
  /** The last error of the event stream, or null (`session.streamError`). */
  streamError: ChatSession['streamError']
}

export interface ChatSignature {
  Args: {
    session: ChatSession
    /**
     * Where the notifications go. The default is the Joinery toaster of the app
     * (`toastsFor(owner)`); the app renders `<Toaster />` once.
     */
    toasts?: ToastSink
    /**
     * The Dovetail SyncClient of the app. With it, the Dovetail toast bridge also shows the
     * sync events: offline, back online, and refused writes.
     */
    syncClient?: ToastBridgeSignature['Args']['client']
    /** The Marquetry catalog of the gen-UI parts. The default is the Joinery catalog. */
    catalog?: RenderCatalog
    /** The Marquetry registry of the gen-UI parts. The default is the Joinery registry. */
    registry?: Registry
  }
  Blocks: {
    /** A layout of the host, with each part. */
    default: [ChatParts]
    /** More actions in the composer, for example `<VoiceButton>`. */
    actions: []
  }
  Element: HTMLElement
}

/** The toast kind of each notification kind. */
function show(toasts: ToastSink, notice: ChatNotice): void {
  if (notice.kind === 'run-done') toasts.success(notice.title)
  else if (notice.kind === 'approval-needed') toasts.warning(notice.title)
  else toasts.error(notice.title)
}

export default class Chat extends Component<ChatSignature> {
  /** Shows the notifications of the session as toasts, also after `@session` changes. */
  notices = modifier((_element: HTMLElement, [session]: [ChatSession]) => {
    const toasts = this.args.toasts ?? toastsFor(this)
    return session.onNotice(notice => show(toasts, notice))
  })

  <template>
    <section
      class='foreman-chat'
      aria-label='Chat'
      data-state={{@session.state}}
      data-test-foreman-chat
      {{this.notices @session}}
      ...attributes
    >
      {{#if @syncClient}}
        <ToastBridge @client={{@syncClient}} />
      {{/if}}
      {{#if (has-block)}}
        {{yield
          (hash
            Thread=(component Thread session=@session catalog=@catalog registry=@registry)
            Composer=(component Composer session=@session)
            TurnBar=(component TurnBar session=@session)
            AgentPicker=(component AgentPicker session=@session)
            SkillsPanel=(component SkillsPanel session=@session)
            Presence=(component Presence session=@session)
            session=@session
            commandError=@session.commandError
            streamError=@session.streamError
          )
        }}
      {{else}}
        <div class='foreman-chat-main'>
          <Thread @session={{@session}} @catalog={{@catalog}} @registry={{@registry}} />
          {{#if @session.streamError}}
            <p class='foreman-error' role='alert' data-test-foreman-stream-error>
              {{@session.streamError.message}}
            </p>
          {{/if}}
          {{#if @session.commandError}}
            <p class='foreman-error' role='alert' data-test-foreman-command-error>
              {{@session.commandError}}
            </p>
          {{/if}}
          <TurnBar @session={{@session}} />
          <Composer @session={{@session}}>
            <:actions>{{yield to='actions'}}</:actions>
          </Composer>
        </div>
        <div class='foreman-chat-side'>
          <Presence @session={{@session}} />
          <AgentPicker @session={{@session}} />
          <SkillsPanel @session={{@session}} />
        </div>
      {{/if}}
    </section>
  </template>
}

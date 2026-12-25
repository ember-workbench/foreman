// <Foreman::Composer>: the text field, the attachments and a slot for more actions (for example
// the voice button of M5). It locks while an agent holds the turn (the session machine), it
// queues messages while the connection is closed (the OutboxMachine), and it edits an earlier
// message in the `editing` state of the ComposerMachine.
import Component from '@glimmer/component'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { guidFor } from '@ember/object/internals'
import { Badge, Button, Label, Textarea } from '@ember-joinery/ember'
import type { ChatAttachment } from './connection.ts'
import type { ChatSession } from './session.ts'

/** `ready`, `locked`, `offline` or `editing`: from the machines of the session. */
export type ComposerState = 'ready' | 'locked' | 'offline' | 'editing'

export interface ComposerSignature {
  Args: {
    session: ChatSession
    /** The placeholder of the text field. */
    placeholder?: string
  }
  Blocks: {
    /** More actions beside Send, for example `<VoiceButton>`. */
    actions: []
  }
  Element: HTMLFormElement
}

/** The key code of a key that an input method takes. */
const INPUT_METHOD_KEY = 229

/**
 * True for a key that an input method uses to end a word. Safari ends the word before it sends the
 * key, so `isComposing` is false there, and only the key code tells it.
 */
const endsWord = (event: KeyboardEvent) => event.isComposing || event.keyCode === INPUT_METHOD_KEY

export default class Composer extends Component<ComposerSignature> {
  /** The files of each chat, because the app can give a different chat to the same composer. */
  @tracked files: ReadonlyMap<ChatSession, readonly ChatAttachment[]> = new Map()

  id = guidFor(this)

  /** The files that go with the next message. */
  get attachments(): readonly ChatAttachment[] {
    return this.files.get(this.args.session) ?? []
  }

  #setFiles(session: ChatSession, attachments: readonly ChatAttachment[]): void {
    const files = new Map(this.files)
    if (attachments.length > 0) files.set(session, attachments)
    else files.delete(session)
    this.files = files
  }

  get state(): ComposerState {
    const { session } = this.args
    if (session.editOf !== null) return 'editing'
    if (session.agentsHoldTurn) return 'locked'
    if (session.isOffline) return 'offline'
    return 'ready'
  }

  get isLocked(): boolean {
    return this.state === 'locked'
  }

  get isEditing(): boolean {
    return this.state === 'editing'
  }

  get note(): string | null {
    const { session } = this.args
    switch (this.state) {
      case 'locked': {
        const holder = session.holder
        return holder === null
          ? 'An agent holds the turn.'
          : `${session.nameOf(holder)} holds the turn.`
      }
      case 'offline':
        return 'You are offline. Messages wait until the connection opens.'
      case 'editing':
        return 'You edit an earlier message. The answer makes a new branch.'
      case 'ready':
        return null
    }
  }

  get cannotSend(): boolean {
    const { session } = this.args
    return !session.canSend || session.draft.trim() === ''
  }

  get placeholder(): string {
    return this.args.placeholder || 'Write a message'
  }

  setDraft = (value: string): void => {
    this.args.session.draft = value
  }

  submit = (event: Event): void => {
    event.preventDefault()
    if (this.cannotSend) return
    const { session } = this.args
    const text = session.draft.trim()
    const attachments = [...this.attachments]
    session.draft = ''
    this.#setFiles(session, [])
    void this.#send(text, attachments)
  }

  /** Sends the text. When the server refuses it, the text and the files come back. */
  async #send(text: string, attachments: ChatAttachment[]): Promise<void> {
    const { session } = this.args
    const edited = session.turns.find(turn => turn.id === session.editOf)
    const waits = session.isOffline && edited === undefined
    await session.send(text, attachments)
    if (waits || !session.messageRefused || session.draft !== '') return
    if (edited !== undefined) session.edit(edited)
    session.draft = text
    this.#setFiles(session, [...attachments, ...(this.files.get(session) ?? [])])
  }

  /** Enter sends; Shift and Enter add a new line. */
  keydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || event.shiftKey || endsWord(event)) return
    this.submit(event)
  }

  attach = (event: Event): void => {
    const input = event.target
    if (!(input instanceof HTMLInputElement)) return
    const files = [...(input.files ?? [])]
    this.#setFiles(this.args.session, [
      ...this.attachments,
      ...files.map(file => ({
        name: file.name,
        mediaType: file.type || 'application/octet-stream',
        url: URL.createObjectURL(file),
        // The connection uploads the bytes when it sends the message (ADR 0140).
        file,
      })),
    ])
    input.value = ''
  }

  cancelEdit = (): void => {
    this.args.session.cancelEdit()
  }

  <template>
    <form
      class='foreman-composer'
      aria-label='Write a message'
      data-state={{this.state}}
      data-test-foreman-composer
      {{on 'submit' this.submit}}
      ...attributes
    >
      {{#if this.note}}
        <p class='foreman-muted' role='status' data-test-foreman-composer-note>{{this.note}}</p>
      {{/if}}
      {{#if @session.queued.length}}
        <ul class='foreman-plain-list' aria-label='Messages that wait to send'>
          {{#each @session.queued as |message|}}
            <li class='foreman-row'>
              <Badge @variant='outline'>Waiting</Badge>
              <span data-test-foreman-queued>{{message.text}}</span>
            </li>
          {{/each}}
        </ul>
      {{/if}}
      <Label for='{{this.id}}-message' class='foreman-visually-hidden'>Message</Label>
      <Textarea
        id='{{this.id}}-message'
        placeholder={{this.placeholder}}
        disabled={{this.isLocked}}
        @value={{@session.draft}}
        @onValueChange={{this.setDraft}}
        {{on 'keydown' this.keydown}}
      />
      {{#if this.attachments.length}}
        <ul class='foreman-row foreman-plain-list' aria-label='Attached files'>
          {{#each this.attachments as |file|}}
            <li><Badge @variant='secondary' data-test-foreman-attachment>{{file.name}}</Badge></li>
          {{/each}}
        </ul>
      {{/if}}
      <div class='foreman-row foreman-row-end'>
        <Label for='{{this.id}}-files' class='foreman-attach'>Attach files</Label>
        <input
          id='{{this.id}}-files'
          class='foreman-visually-hidden'
          type='file'
          multiple
          disabled={{this.isLocked}}
          {{on 'change' this.attach}}
        />
        <span class='foreman-row' data-test-foreman-composer-actions>{{yield to='actions'}}</span>
        {{#if this.isEditing}}
          <Button @variant='ghost' type='button' {{on 'click' this.cancelEdit}}>Cancel edit</Button>
        {{/if}}
        <Button type='submit' disabled={{this.cannotSend}}>Send</Button>
      </div>
    </form>
  </template>
}

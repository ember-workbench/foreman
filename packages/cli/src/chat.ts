// `foreman chat`: the terminal chat on the same protocol as the Ember chat (ADR 0031, ADR 0033).
// The commands go over the JSON:API: a message is a user turn, its user message, and an agent
// turn (ADR 0027); with more than one agent, a multi-agent turn (ADR 0122). An answer is a PATCH
// of the approval, and a stop is `POST /foreman/turns/{id}/stop` of the current turn. The events
// come over Dovetail in the room of the session. On a terminal the UI is Ink (ADR 0172); with a
// stdin that is not a terminal, or with `--message`, it is plain lines.
import type { Command } from 'commander'
import type { SessionEvent } from '@foreman-ts/protocol'
import type { ApiRecord, ForemanApi } from './api'
import { recordOf } from './api'
import { ChatStore, initialChat } from './chat-view'
import type { PendingApproval } from './chat-view'
import { DovetailLink } from './dovetail'
import { CliError, CliExit } from './io'
import type { Context, ServerSettings } from './io'
import { lineReader } from './lines'
import type { LineReader } from './lines'

export interface ChatOptions extends ServerSettings {
  agent?: string
  user?: string
  session?: string
  title?: string
  message?: string
}

/** The end of an agent turn, or of all the turns of a multi-agent turn. */
export interface TurnEnd {
  state: 'done' | 'error' | 'cancelled'
  message?: string
}

const END_EVENTS: Record<string, TurnEnd['state']> = {
  finish: 'done',
  fail: 'error',
  cancel: 'cancelled',
}

const ref = (type: string, id: string) => ({ data: { type, id } })

const nameOf = (agent: ApiRecord) => {
  const name = agent.attributes['name']
  return typeof name === 'string' ? name : agent.id
}

/** The agents that `--agent` names (`a,b` for a multi-agent turn). */
async function namedAgents(api: ForemanApi, names: string): Promise<ApiRecord[]> {
  const agents: ApiRecord[] = []
  for (const name of names.split(',').map(item => item.trim())) {
    if (name === '') continue
    const agent = await api.find('agent', name)
    if (agent === null) throw new CliError(`No agent has the id or name ${name}.`)
    agents.push(agent)
  }
  return agents
}

/** The only agent of the registry. Fails when there are none or more than one. */
async function onlyAgent(api: ForemanApi): Promise<ApiRecord> {
  const agents = await api.list('agent')
  const only = agents[0]
  if (agents.length === 1 && only !== undefined) return only
  throw new CliError(
    agents.length === 0
      ? 'The registry has no agent. Add one with "foreman agent add".'
      : 'The registry has more than one agent. Choose one with --agent.',
  )
}

/** The agents of the chat: by name or id (`a,b` for a multi-agent turn), or the only agent. */
async function chatAgents(api: ForemanApi, names: string | undefined): Promise<ApiRecord[]> {
  const named = names === undefined ? [] : await namedAgents(api, names)
  return named.length > 0 ? named : [await onlyAgent(api)]
}

/** Asks the user to approve a tool call. */
export type AskApproval = (approval: PendingApproval) => Promise<boolean>

export interface ChatSessionOptions {
  context: Context
  api: ForemanApi
  link: DovetailLink
  session: string
  user: string
  agents: ApiRecord[]
  /** Asks for each approval. Default: wait for `answer()`. */
  ask?: AskApproval
  /** Writes the text of the agents to the output, as plain lines. */
  plain?: boolean
}

/** One chat in a session. Its store has the view model of the UI. */
export class ChatSession {
  readonly store: ChatStore
  readonly #context: Context
  readonly #api: ForemanApi
  readonly #link: DovetailLink
  readonly #session: string
  readonly #user: string
  readonly #agents: ApiRecord[]
  readonly #ask: AskApproval
  readonly #plain: boolean
  readonly #answered = new Set<string>()
  #speaker: string | null = null
  #approvals: Promise<void> = Promise.resolve()
  #waiting: { needed: number; ends: TurnEnd[]; resolve(end: TurnEnd): void } | null = null
  #lastTurn: string | null = null
  #answer: ((yes: boolean) => void) | null = null

  constructor(options: ChatSessionOptions) {
    this.#context = options.context
    this.#api = options.api
    this.#link = options.link
    this.#session = options.session
    this.#user = options.user
    this.#agents = options.agents
    this.#plain = options.plain ?? false
    this.#ask =
      options.ask ??
      (() =>
        new Promise(resolve => {
          this.#answer = resolve
        }))
    this.store = new ChatStore(
      initialChat(Object.fromEntries(options.agents.map(agent => [agent.id, nameOf(agent)]))),
    )
    this.#link.onFeed((_room, op) => {
      if (op.op !== 'upsert') return
      for (const item of [op.document.data].flat()) {
        const record = recordOf(item)
        if (record === null) continue
        this.store.dispatch({ type: 'record', record })
        if (record.type === 'approval' && record.attributes['state'] === 'pending')
          this.#approvals = this.#approvals.then(() => this.#approve(record)).catch(this.#report)
      }
    })
    this.#link.onEvent(event => {
      this.store.dispatch({ type: 'event', event })
      this.#event(event)
    })
  }

  /** True when the link to the server stopped for good. */
  get isClosed(): boolean {
    return this.#link.isClosed
  }

  get agentName(): string {
    return this.#agents.map(nameOf).join(', ')
  }

  #event(event: SessionEvent): void {
    if (event.type === 'token.delta' && this.#plain) this.#printToken(event)
    else if (event.type === 'machine' && event.machine === 'turn') this.#recordEnd(event)
  }

  /** Prints the text of a token, with the name of the agent when the agent changes. */
  #printToken(event: Extract<SessionEvent, { type: 'token.delta' }>): void {
    if (this.#speaker !== event.turn) {
      const { names, authors } = this.store.state
      const name = names[authors[event.turn] ?? ''] ?? 'Agent'
      this.#context.out(`${this.#speaker === null ? '' : '\n'}${name}: `)
      this.#speaker = event.turn
    }
    this.#context.out(event.text)
  }

  /** The end that a turn event tells, or null when the event is not the end of an agent turn. */
  #endOf(event: Extract<SessionEvent, { type: 'machine' }>): TurnEnd | null {
    const state = END_EVENTS[event.event]
    // Only the end of an agent turn counts: the store knows the author of each agent turn.
    if (state === undefined || !(event.id in this.store.state.authors)) return null
    const first = event.args[0]
    return state === 'error' && typeof first === 'string' ? { state, message: first } : { state }
  }

  /** Records the end of an agent turn, and wakes the `send` that waits for it. */
  #recordEnd(event: Extract<SessionEvent, { type: 'machine' }>): void {
    const waiting = this.#waiting
    const end = waiting === null ? null : this.#endOf(event)
    if (end === null || waiting === null) return
    waiting.ends.push(end)
    // A stop ends the queue of a multi-agent turn (ADR 0122).
    if (end.state === 'cancelled' || waiting.ends.length >= waiting.needed)
      waiting.resolve(waiting.ends.find(item => item.state !== 'done') ?? { state: 'done' })
  }

  /** Tells the user about an error that does not end the chat. */
  readonly #report = (error: unknown): void => {
    const text = error instanceof Error ? error.message : String(error)
    if (this.#plain) this.#context.err(`foreman: ${text}\n`)
    else this.store.dispatch({ type: 'notice', text })
  }

  /** Answers the pending approval, when no `ask` was given. */
  answer(yes: boolean): void {
    const answer = this.#answer
    this.#answer = null
    answer?.(yes)
  }

  /** The tool call that an approval is for, or null when it has none. */
  async #toolCallOf(approval: ApiRecord): Promise<ApiRecord | null> {
    const callId = approval.relationships?.['toolCall']?.data
    if (callId === null || callId === undefined || Array.isArray(callId)) return null
    return this.#api.get('tool-call', callId.id)
  }

  /** What the user sees of an approval: its prompt and the arguments of its tool call. */
  async #pendingOf(approval: ApiRecord): Promise<PendingApproval> {
    const prompt = approval.attributes['prompt']
    const call = await this.#toolCallOf(approval)
    return {
      id: approval.id,
      prompt: typeof prompt === 'string' ? prompt : 'Approve?',
      arguments: call === null ? '' : JSON.stringify(call.attributes['arguments'] ?? {}),
    }
  }

  /** Asks the user to approve or deny a tool call, and sends the answer. */
  async #approve(approval: ApiRecord): Promise<void> {
    if (this.#answered.has(approval.id)) return
    this.#answered.add(approval.id)
    const yes = await this.#ask(await this.#pendingOf(approval))
    await this.#api.update('approval', approval.id, { answer: yes ? 'approve' : 'deny' })
    if (this.#plain) this.#context.out(yes ? 'Approved.\n' : 'Denied.\n')
  }

  /** Stops the current agent turn. In a multi-agent turn, that ends the queue too. */
  async stop(): Promise<void> {
    const turn = this.store.state.current ?? this.#lastTurn
    if (turn !== null) await this.#api.stopTurn(turn)
  }

  /** Sends one message and waits for the end of the agent turn (of each agent). */
  async send(text: string): Promise<TurnEnd> {
    this.store.dispatch({ type: 'user', text })
    const session = ref('session', this.#session)
    const userTurn = await this.#api.create(
      'turn',
      { author: 'user', authorId: this.#user },
      { session },
    )
    await this.#api.create(
      'message',
      { role: 'user', parts: [{ type: 'text', text }] },
      { turn: ref('turn', userTurn.id) },
    )
    let stopClose = () => {}
    const ended = new Promise<TurnEnd>(resolve => {
      this.#waiting = { needed: this.#agents.length, ends: [], resolve }
      stopClose = this.#link.onClose(() =>
        resolve({ state: 'error', message: 'The connection closed.' }),
      )
    })
    const stopInterrupt = this.#plain
      ? this.#context.interrupt(() => this.#stopOrReport())
      : () => {}
    let end: TurnEnd
    try {
      await this.#startAgentTurn(session)
      end = await ended
    } finally {
      stopInterrupt()
      stopClose()
      this.#waiting = null
    }
    await this.#approvals
    if (this.#plain) this.#printEnd(end)
    return end
  }

  /** Stops the turn, and prints the reason when that fails. */
  #stopOrReport(): void {
    this.stop().catch(this.#report)
  }

  /** Makes the turn of the agents (one turn for a queue of agents). */
  async #startAgentTurn(session: ReturnType<typeof ref>): Promise<void> {
    const [first] = this.#agents
    const many = this.#agents.length > 1
    const agentTurn = await this.#api.create(
      'turn',
      { author: 'agent', authorId: first?.id ?? '' },
      {
        session,
        ...(many
          ? { agents: { data: this.#agents.map(agent => ({ type: 'agent', id: agent.id })) } }
          : {}),
      },
    )
    this.#lastTurn = agentTurn.id
  }

  /** Ends the line of the agent, and tells how the turn ended when it did not end well. */
  #printEnd(end: TurnEnd): void {
    if (this.#speaker !== null) this.#context.out('\n')
    this.#speaker = null
    if (end.state === 'error') this.#context.out(`The turn failed: ${end.message ?? 'no reason'}\n`)
    if (end.state === 'cancelled') this.#context.out('The turn stopped.\n')
  }
}

/** The lines of the chat: a prompt, and `/exit` to stop. Gives the exit code. */
async function promptLoop(context: Context, chat: ChatSession, lines: LineReader): Promise<number> {
  for (;;) {
    context.out('> ')
    const line = await lines.next()
    if (line === null || /^\/(exit|quit)\s*$/.test(line.trim())) return 0
    if (line.trim() === '') continue
    await chat.send(line)
    if (chat.isClosed) return 1
  }
}

/** The plain chat: a prompt, the lines of the agents, and `y` or `n` for each approval. */
async function plainChat(
  context: Context,
  options: ChatOptions,
  chat: { make: (ask: AskApproval) => ChatSession; session: string },
): Promise<number> {
  const lines = lineReader(context.io.stdin ?? process.stdin)
  try {
    const session = chat.make(async approval => {
      const args = approval.arguments === '' ? '' : ` ${approval.arguments}`
      context.out(`\n${approval.prompt}${args} [y/N] `)
      const line = await lines.next()
      return line !== null && /^\s*y(es)?\s*$/i.test(line)
    })
    if (options.message !== undefined) {
      const end = await session.send(options.message)
      return end.state === 'done' ? 0 : 1
    }
    context.out(
      `Chat with ${session.agentName} in the session ${chat.session}. Type /exit to stop.\n`,
    )
    return await promptLoop(context, session, lines)
  } finally {
    lines.close()
  }
}

/** The id of the session of a chat: the one that `--session` names, or a new one. */
async function sessionOf(api: ForemanApi, options: ChatOptions): Promise<string> {
  if (options.session !== undefined) {
    const record = await api.get('session', options.session)
    if (record === null) throw new CliError(`No session has the id ${options.session}.`)
    return record.id
  }
  const record = await api.create('session', {
    mode: 'strict',
    ...(options.title === undefined ? {} : { title: options.title }),
  })
  return record.id
}

/** The link to the server, with the token of the settings. */
function connectLink(context: Context, options: ChatOptions): Promise<DovetailLink> {
  const { baseUrl, token } = context.settings(options)
  return DovetailLink.connect({
    baseUrl,
    fetch: context.fetch,
    ...(token === undefined ? {} : { token }),
  })
}

/** Runs a chat. It gives the exit code. */
export async function runChat(context: Context, options: ChatOptions): Promise<number> {
  const api = context.api(options)
  const user = options.user || context.env['FOREMAN_USER'] || (await api.whoami())
  const agents = await chatAgents(api, options.agent)
  const session = await sessionOf(api, options)
  const link = await connectLink(context, options)
  const stdin = context.io.stdin ?? process.stdin
  const terminal = options.message === undefined && 'isTTY' in stdin && stdin.isTTY === true
  try {
    await link.join(`session:${session}`)
    const make = (ask?: AskApproval) =>
      new ChatSession({
        ...{ context, api, link, session, user, agents },
        plain: !terminal,
        ...(ask === undefined ? {} : { ask }),
      })
    if (!terminal) return await plainChat(context, options, { make, session })
    // Ink and React load only for the terminal UI.
    const { runInk } = await import('./chat-ui')
    return await runInk(make(), stdin, session)
  } finally {
    link.close()
  }
}

/** Adds `chat` to the program. */
export function chatCommand(context: Context, program: Command): void {
  program
    .command('chat')
    .description(
      'Chat with an agent in the terminal: send a message, read the agent turn as it streams, approve or deny tool calls, and stop a turn.',
    )
    .option(
      '-a, --agent <names>',
      'The agent, by name or id. Give "a,b" for a multi-agent turn. Default: the only agent.',
    )
    .option(
      '-u, --user <id>',
      'The id of the user, as the server knows it. Default: FOREMAN_USER, then whoami.',
    )
    .option('-s, --session <id>', 'Continue this session. Default: a new session.')
    .option('--title <title>', 'The title of a new session.')
    .option('-m, --message <text>', 'Send this one message, wait for the turn, and stop.')
    .action(async (_options: unknown, cmd: Command) => {
      const options: ChatOptions = cmd.optsWithGlobals()
      const code = await runChat(context, options)
      if (code !== 0) throw new CliExit(code)
    })
}

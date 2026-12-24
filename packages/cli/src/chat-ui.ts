// The Ink UI of `foreman chat` (ADR 0172). `ChatView` renders the view model of `chat-view.ts`;
// `ChatApp` reads the keys: Enter sends, Esc stops the current turn, `y` or `n` answers an
// approval, and `/exit` or Ctrl+C ends the chat. It is `createElement` with no JSX, so the
// package needs no JSX config.
import { createElement as h, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { Box, Text, render, useApp, useInput } from 'ink'
import type { ChatSession } from './chat'
import type { ChatLine, ChatState } from './chat-view'

function lineView(line: ChatLine, key: number): ReactElement {
  switch (line.kind) {
    case 'user':
      return h(Text, { key, color: 'cyan' }, `> ${line.text}`)
    case 'agent':
      return h(Text, { key }, h(Text, { bold: true }, `${line.name}: `), line.text)
    case 'thinking':
      return h(Text, { key, dimColor: true, italic: true }, `(thinking) ${line.text}`)
    case 'tool':
      return h(
        Text,
        { key, color: 'magenta' },
        `Tool ${line.name} ${line.arguments}: ${line.state}`,
      )
    case 'notice':
      return h(Text, { key, color: 'yellow' }, line.text)
  }
}

export interface ChatViewProps {
  state: ChatState
  /** The text that the user types. */
  input: string
  /** True while a message waits for its agent turn. */
  busy: boolean
}

/** The chat on the screen: the lines, the pending approval, and the input line. */
export function ChatView({ state, input, busy }: ChatViewProps): ReactElement {
  const { approval } = state
  const footer =
    approval !== null
      ? h(
          Text,
          { color: 'yellow' },
          `${approval.prompt}${approval.arguments === '' ? '' : ` ${approval.arguments}`} [y/N]`,
        )
      : busy
        ? h(Text, { dimColor: true }, 'The agent works. Press Esc to stop the turn.')
        : h(Text, null, `> ${input}`)
  return h(
    Box,
    { flexDirection: 'column' },
    state.members.length === 0
      ? null
      : h(Text, { dimColor: true }, `In the session: ${state.members.join(', ')}`),
    ...state.lines.map(lineView),
    footer,
  )
}

/** A key that the user pressed, as Ink gives it. */
type Key = Parameters<Parameters<typeof useInput>[0]>[1]

/** The chat with its keys. */
export function ChatApp({
  chat,
}: {
  chat: Pick<ChatSession, 'store' | 'send' | 'stop' | 'answer'>
}): ReactElement {
  const state = useSyncExternalStore(chat.store.subscribe, () => chat.store.state)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const { exit } = useApp()
  const fail = (error: unknown) =>
    chat.store.dispatch({
      type: 'notice',
      text: error instanceof Error ? error.message : String(error),
    })
  const submit = () => {
    const message = input.trim()
    if (/^\/(exit|quit)$/.test(message)) return exit()
    if (message === '' || busy) return
    setInput('')
    setBusy(true)
    chat
      .send(message)
      .catch(fail)
      .finally(() => setBusy(false))
  }
  const edit = (text: string, key: Key) => {
    if (key.backspace || key.delete) setInput(value => value.slice(0, -1))
    else if (!key.ctrl && !key.meta) setInput(value => value + text)
  }
  useInput((text, key) => {
    if (state.approval !== null) {
      const answer = text.toLowerCase()
      if (answer === 'y' || answer === 'n' || key.return) chat.answer(answer === 'y')
      return
    }
    if (key.escape) {
      if (busy) chat.stop().catch(fail)
      return
    }
    if (key.return) return submit()
    edit(text, key)
  })
  return h(ChatView, { state, input, busy })
}

/** Runs the Ink chat until the user ends it. It gives the exit code. */
export async function runInk(
  chat: ChatSession,
  stdin: NodeJS.ReadableStream,
  session: string,
): Promise<number> {
  chat.store.dispatch({
    type: 'notice',
    text: `Chat with ${chat.agentName} in the session ${session}. Type /exit to stop.`,
  })
  const app = render(h(ChatApp, { chat }), { stdin })
  await app.waitUntilExit()
  return chat.isClosed ? 1 : 0
}

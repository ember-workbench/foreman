// The keys of the Ink chat, on a fake terminal: a stdin in raw mode and a stdout that keeps
// the last frame.
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { describe, expect, it } from 'vitest'
import { ChatApp } from '../src/chat-ui.ts'
import { ChatStore, initialChat } from '../src/chat-view.ts'
import { until } from './helpers.ts'

function terminal() {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  let frame = ''
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40, isTTY: true })
  stdout.on('data', (chunk: Buffer) => {
    frame += chunk.toString()
  })
  return { stdin, stdout, frame: () => frame, press: (text: string) => stdin.write(text) }
}

/** A chat with a store and the calls of the app. */
function fakeChat() {
  const calls: string[] = []
  let finish = () => {}
  const chat = {
    store: new ChatStore(initialChat()),
    send: (text: string) => {
      calls.push(`send ${text}`)
      return new Promise<{ state: 'done' }>(resolve => {
        finish = () => resolve({ state: 'done' })
      })
    },
    stop: async () => {
      calls.push('stop')
    },
    answer: (yes: boolean) => calls.push(`answer ${yes}`),
  }
  return { chat, calls, finish: () => finish() }
}

describe('ChatApp', () => {
  it('sends the typed line on Enter, stops on Esc, and answers an approval with y', async () => {
    const term = terminal()
    const { chat, calls, finish } = fakeChat()
    const app = render(createElement(ChatApp, { chat }), {
      stdin: term.stdin,
      stdout: term.stdout,
      exitOnCtrlC: false,
      patchConsole: false,
      // The fake terminal is interactive. Without this option, Ink finds CI in the
      // environment and does not use interactive mode.
      interactive: true,
    })
    term.press('Hi')
    await until(() => term.frame().includes('> Hi'))
    term.press('\r')
    await until(() => calls.includes('send Hi'))
    await until(() => term.frame().includes('Press Esc'))
    term.press('\u001b')
    await until(() => calls.includes('stop'))
    finish()
    chat.store.dispatch({
      type: 'record',
      record: { type: 'approval', id: 'p1', attributes: { state: 'pending', prompt: 'Run it?' } },
    })
    await until(() => term.frame().includes('Run it? [y/N]'))
    term.press('y')
    await until(() => calls.includes('answer true'))
    expect(calls).toEqual(['send Hi', 'stop', 'answer true'])
    for (const [key, answer] of [
      ['N', 'answer false'],
      ['Y', 'answer true'],
    ] as const) {
      calls.length = 0
      term.press(key)
      await until(() => calls.length > 0)
      expect(calls).toEqual([answer])
    }
    app.unmount()
  })

  it('edits the line, and does not send an empty line or a line while the agent works', async () => {
    const term = terminal()
    const { chat, calls, finish } = fakeChat()
    const app = render(createElement(ChatApp, { chat }), {
      stdin: term.stdin,
      stdout: term.stdout,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    const pause = () => new Promise(resolve => setTimeout(resolve, 40))
    // An Esc with no turn, an empty line and a control key do nothing.
    for (const key of ['\u001b', '\r', '\u0001', 'H', 'i', 'x', '\u007f', '!', '\r']) {
      term.press(key)
      await pause()
    }
    expect(calls).toEqual(['send Hi!'])
    for (const key of ['M', 'e', '\r']) {
      term.press(key)
      await pause()
    }
    expect(calls).toEqual(['send Hi!'])
    finish()
    await pause()
    term.press('\r')
    await pause()
    expect(calls).toEqual(['send Hi!', 'send Me'])
    finish()
    await pause()
    for (const key of ['/', 'e', 'x', 'i', 't', '\r']) {
      term.press(key)
      await pause()
    }
    await app.waitUntilExit()
    expect(calls).toEqual(['send Hi!', 'send Me'])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FakePcmMicrophone,
  FakeWebSocket,
  RECORDED_DEEPGRAM_STREAM,
  RECORDED_PHRASE,
} from '@foreman-ts/test-support'
import { deepgramLive, silentAmplitude } from '../src/index.ts'
import type { PcmMicrophone, Transcript } from '../src/index.ts'

function setup(options: Partial<Parameters<typeof deepgramLive>[0]> = {}) {
  const sockets = FakeWebSocket.sockets()
  const microphone = new FakePcmMicrophone()
  const stt = deepgramLive({ apiKey: 'dg-key', microphone, socket: sockets.factory, ...options })
  return { sockets, microphone, stt }
}

async function open(options: Partial<Parameters<typeof deepgramLive>[0]> = {}) {
  const { sockets, microphone, stt } = setup(options)
  const pending = stt.listen({ language: 'en-US' })
  const socket = sockets.last
  if (!socket) throw new Error('no socket')
  socket.open()
  const session = await pending
  const heard: Transcript[] = []
  session.onTranscript(transcript => heard.push(transcript))
  return { socket, microphone, session, heard }
}

describe('deepgramLive', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens the live socket with the key as a subprotocol, then starts the microphone', async () => {
    const { sockets, microphone, stt } = setup()
    const pending = stt.listen({ language: 'en-US' })
    const socket = sockets.last
    expect(socket?.url).toBe(
      'wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true&language=en-US',
    )
    expect(socket?.protocols).toEqual(['token', 'dg-key'])
    expect(microphone.sampleRate).toBe(null)
    socket?.open()
    await pending
    expect(microphone.sampleRate).toBe(16000)
  })

  it('sends each chunk of the microphone as binary PCM16', async () => {
    const { socket, microphone } = await open()
    microphone.say(Int16Array.from([1, 2, 3]))
    expect(socket.binary.map(chunk => Array.from(chunk as Int16Array))).toEqual([[1, 2, 3]])
  })

  it('gives the interim results as partials and the final result as final', async () => {
    const { socket, heard } = await open()
    for (const message of RECORDED_DEEPGRAM_STREAM) socket.receive(message)
    expect(heard).toEqual([
      { text: 'Book a', final: false },
      { text: 'Book a table for two', final: false },
      { text: RECORDED_PHRASE, final: true },
    ])
  })

  it('joins the final results after each other', async () => {
    const { socket, heard } = await open()
    const result = (transcript: string, is_final: boolean) => ({
      type: 'Results',
      is_final,
      channel: { alternatives: [{ transcript }] },
    })
    socket.receive(result('Hello', true))
    socket.receive(result('there', false))
    socket.receive(result('there friend', true))
    expect(heard.at(-2)).toEqual({ text: 'Hello there', final: false })
    expect(heard.at(-1)).toEqual({ text: 'Hello there friend', final: true })
  })

  it('on stop, sends CloseStream, stops the microphone and gives the text when the socket closes', async () => {
    const { socket, microphone, session } = await open()
    socket.receive(RECORDED_DEEPGRAM_STREAM[0])
    const stopped = session.stop()
    expect(microphone.stopped).toBe(true)
    expect(socket.sentJson()).toContainEqual({ type: 'CloseStream' })
    socket.receive(RECORDED_DEEPGRAM_STREAM[2])
    socket.close()
    await expect(stopped).resolves.toBe(RECORDED_PHRASE)
  })

  it('on stop, gives the text after the grace time when the server does not close', async () => {
    const { socket, session } = await open({ closeTimeoutMs: 1000 })
    socket.receive(RECORDED_DEEPGRAM_STREAM[2])
    const stopped = session.stop()
    vi.advanceTimersByTime(1000)
    await expect(stopped).resolves.toBe(RECORDED_PHRASE)
    expect(socket.readyState).toBe(3)
  })

  it('sends KeepAlive on an interval while it listens, and not after stop', async () => {
    const { socket, session } = await open({ keepAliveMs: 3000 })
    const keepAlives = () =>
      socket.sentJson().filter(message => (message as { type: string }).type === 'KeepAlive').length
    vi.advanceTimersByTime(3000)
    expect(keepAlives()).toBe(1)
    vi.advanceTimersByTime(3000)
    expect(keepAlives()).toBe(2)
    const stopped = session.stop()
    socket.close()
    await stopped
    vi.advanceTimersByTime(9000)
    expect(keepAlives()).toBe(2)
  })

  it('on cancel, closes the socket, stops the microphone and gives no more transcripts', async () => {
    const { socket, microphone, session, heard } = await open()
    session.cancel()
    expect(socket.readyState).toBe(3)
    expect(microphone.stopped).toBe(true)
    socket.receive(RECORDED_DEEPGRAM_STREAM[0])
    expect(heard).toEqual([])
  })

  it('fails to listen when the socket cannot connect', async () => {
    const { sockets, microphone, stt } = setup()
    const pending = stt.listen()
    sockets.last?.fail()
    await expect(pending).rejects.toThrow('Deepgram live could not connect')
    expect(microphone.sampleRate).toBe(null)
  })

  it('gives the level of the microphone', async () => {
    const { session, microphone } = await open()
    microphone.amplitude.set(0.4)
    expect(session.amplitude.level()).toBe(0.4)
  })
  it('stops the microphone and the KeepAlive when the server closes the socket', async () => {
    const { socket, microphone, session } = await open({ keepAliveMs: 3000 })
    socket.receive(RECORDED_DEEPGRAM_STREAM[2])
    socket.close()
    expect(microphone.stopped).toBe(true)
    vi.advanceTimersByTime(9000)
    expect(socket.sent).toEqual([])
    await expect(session.stop()).resolves.toBe(RECORDED_PHRASE)
  })

  /** A microphone that opens when the test says so, and counts its stops. */
  function slowMicrophone() {
    const opens: (() => void)[] = []
    let stops = 0
    const microphone: PcmMicrophone = {
      start: () =>
        new Promise(resolve =>
          opens.push(() => resolve({ amplitude: silentAmplitude, stop: () => void (stops += 1) })),
        ),
    }
    return { microphone, open: () => opens[0]?.(), stops: () => stops }
  }

  it('stops the microphone when the server closed the socket before it opened', async () => {
    const slow = slowMicrophone()
    const { sockets, stt } = setup({ microphone: slow.microphone })
    const pending = stt.listen()
    sockets.last?.open()
    await vi.advanceTimersByTimeAsync(0)
    sockets.last?.close()
    slow.open()
    const session = await pending
    expect(slow.stops()).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(await session.stop()).toBe('')
  })

  it('stops the microphone one time on stop', async () => {
    const slow = slowMicrophone()
    const { sockets, stt } = setup({ microphone: slow.microphone })
    const pending = stt.listen()
    sockets.last?.open()
    await vi.advanceTimersByTimeAsync(0)
    slow.open()
    const session = await pending
    const stopped = session.stop()
    sockets.last?.close()
    await stopped
    expect(slow.stops()).toBe(1)
  })

  it('stops the microphone when the signal aborted while it opened', async () => {
    const slow = slowMicrophone()
    const abort = new AbortController()
    const { sockets, stt } = setup({ microphone: slow.microphone })
    const pending = stt.listen({ signal: abort.signal })
    sockets.last?.open()
    await vi.advanceTimersByTimeAsync(0)
    abort.abort()
    slow.open()
    await pending
    expect(slow.stops()).toBe(1)
    expect(sockets.last?.readyState).toBe(3)
  })

  it('fails when the signal aborts while the socket opens', async () => {
    const abort = new AbortController()
    const { sockets, microphone, stt } = setup()
    const pending = stt.listen({ signal: abort.signal })
    abort.abort()
    await expect(pending).rejects.toThrow('Deepgram live could not connect')
    expect(sockets.last?.readyState).toBe(3)
    expect(microphone.sampleRate).toBe(null)
  })

  it('closes the socket when the microphone does not open', async () => {
    const microphone: PcmMicrophone = {
      start: async () => {
        throw new Error('The user said no')
      },
    }
    const { sockets, stt } = setup({ microphone })
    const pending = stt.listen()
    sockets.last?.open()
    await expect(pending).rejects.toThrow('The user said no')
    expect(sockets.last?.readyState).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends nothing while the socket closes', async () => {
    const { socket, microphone, session } = await open({ keepAliveMs: 1000, closeTimeoutMs: 50 })
    socket.readyState = 2
    microphone.say(Int16Array.from([1]))
    vi.advanceTimersByTime(1000)
    const stopped = session.stop()
    vi.advanceTimersByTime(50)
    await stopped
    expect(socket.binary).toEqual([])
    expect(socket.sent).toEqual([])
  })

  it('uses the URL of a proxy, and gives no language when it has none', async () => {
    const { sockets, stt } = setup({ url: 'wss://proxy.test/listen' })
    void stt.listen()
    expect(sockets.last?.url).toMatch(/^wss:\/\/proxy\.test\/listen\?model=nova-3/)
    expect(sockets.last?.url).not.toContain('language')
  })

  it('reads no result in other messages', async () => {
    const { socket, heard } = await open()
    for (const message of ['no JSON', 'null', '7', { type: 'Metadata' }]) socket.receive(message)
    socket.receive({ type: 'Results', is_final: false })
    expect(heard).toEqual([{ text: '', final: false }])
  })
})

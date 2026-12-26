import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@foreman-ts/test-support'
import { decodePcm16, encodePcm16, geminiLive, openAIRealtime } from '../src/index.ts'
import type { RealtimeEvent, RealtimeSession } from '../src/index.ts'

const pcm = (...samples: number[]) => Int16Array.from(samples)
/** 2400 samples at 24 kHz: 100 ms of audio. */
const tenthOfASecond = encodePcm16(new Int16Array(2400))

function record(session: RealtimeSession) {
  const events: RealtimeEvent[] = []
  session.on(event => events.push(event))
  return events
}
const types = (events: RealtimeEvent[]) => events.map(event => event.type)

describe('PCM16 as base64', () => {
  it('round-trips the samples, little-endian', () => {
    const encoded = encodePcm16(pcm(0, 1, -1, 32767))
    expect(encoded).toBe('AAABAP///38=')
    expect(Array.from(decodePcm16(encoded))).toEqual([0, 1, -1, 32767])
  })
})

describe('openAIRealtime', () => {
  async function connect(options: Parameters<typeof openAIRealtime>[0] = { apiKey: 'sk-x' }) {
    const sockets = FakeWebSocket.sockets()
    const voice = openAIRealtime({ ...options, socket: sockets.factory })
    const pending = voice.connect()
    const socket = sockets.last
    if (!socket) throw new Error('no socket')
    socket.open()
    const session = await pending
    return { session, socket, events: record(session) }
  }

  it('opens the socket with the realtime subprotocols and sends session.update', async () => {
    const { socket } = await connect({
      apiKey: 'ek_123',
      voice: 'marin',
      instructions: 'Be brief.',
    })
    expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime')
    expect(socket.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_123'])
    expect(socket.sentJson()[0]).toEqual({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: 'Be brief.',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            turn_detection: { type: 'server_vad' },
            transcription: { model: 'gpt-4o-mini-transcribe' },
          },
          output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' },
        },
      },
    })
  })

  it('sends audio and text', async () => {
    const { session, socket } = await connect()
    expect(session.inputRate).toBe(24000)
    session.sendAudio(pcm(1, 2))
    session.sendText('Hello')
    expect(socket.sentJson().slice(1)).toEqual([
      { type: 'input_audio_buffer.append', audio: encodePcm16(pcm(1, 2)) },
      {
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      },
      { type: 'response.create' },
    ])
  })

  it('maps the server events: speech, transcripts, audio and the end of the answer', async () => {
    const { socket, events } = await connect()
    socket.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u1' })
    socket.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'u1' })
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u1',
      transcript: 'What time is it?',
    })
    socket.receive({ type: 'response.created', response: { id: 'r1' } })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket.receive({
      type: 'response.output_audio_transcript.delta',
      item_id: 'a1',
      delta: 'It is',
    })
    socket.receive({ type: 'response.output_audio_transcript.done', transcript: 'It is noon.' })
    socket.receive({ type: 'response.done', response: { id: 'r1' } })
    expect(types(events)).toEqual([
      'speech-started',
      'speech-stopped',
      'transcript',
      'audio',
      'transcript',
      'transcript',
      'response-done',
    ])
    expect(events[2]).toEqual({
      type: 'transcript',
      role: 'user',
      text: 'What time is it?',
      final: true,
    })
    expect(events[5]).toEqual({
      type: 'transcript',
      role: 'assistant',
      text: 'It is noon.',
      final: true,
    })
    const audio = events[3]
    expect(audio?.type === 'audio' && audio.pcm.length).toBe(2400)
    expect(audio?.type === 'audio' && audio.sampleRate).toBe(24000)
  })

  it('accepts the beta names of the audio events', async () => {
    const { socket, events } = await connect()
    socket.receive({ type: 'response.audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket.receive({ type: 'response.audio_transcript.delta', delta: 'Hi' })
    expect(types(events)).toEqual(['audio', 'transcript'])
  })

  it('barge-in: when the user speaks over the answer, it cancels and truncates at the played audio', async () => {
    const { socket, events } = await connect()
    socket.receive({ type: 'response.created', response: { id: 'r1' } })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u2' })
    expect(types(events).slice(-2)).toEqual(['speech-started', 'interrupted'])
    expect(socket.sentJson().slice(1)).toEqual([
      { type: 'response.cancel' },
      { type: 'conversation.item.truncate', item_id: 'a1', content_index: 0, audio_end_ms: 200 },
    ])
  })

  it('barge-in uses the played time of the output when the host gives it', async () => {
    const sockets = FakeWebSocket.sockets()
    const pending = openAIRealtime({ apiKey: 'k', socket: sockets.factory }).connect({
      playedMs: () => 120,
    })
    sockets.last?.open()
    const session = await pending
    const socket = sockets.last
    socket?.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket?.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: tenthOfASecond })
    socket?.receive({ type: 'response.done', response: { id: 'r1' } })
    session.interrupt()
    expect(socket?.sentJson().slice(1)).toEqual([
      { type: 'conversation.item.truncate', item_id: 'a1', content_index: 0, audio_end_ms: 120 },
    ])
  })

  it('drops the audio of the interrupted answer that comes late', async () => {
    const { session, socket, events } = await connect()
    const delta = (item_id: string) => ({
      type: 'response.output_audio.delta',
      item_id,
      delta: tenthOfASecond,
    })
    socket.receive({ type: 'response.created' })
    socket.receive(delta('item_1'))
    session.interrupt()
    socket.receive(delta('item_1'))
    expect(types(events)).toEqual(['audio', 'interrupted'])
    socket.receive(delta('item_2'))
    expect(types(events)).toEqual(['audio', 'interrupted', 'audio'])
  })

  it('gives no error when the server cancelled the answer first', async () => {
    const { socket, events } = await connect()
    socket.receive({
      type: 'error',
      error: { code: 'response_cancel_not_active', message: 'Cancellation failed' },
    })
    expect(events).toEqual([])
  })

  it('closes the socket when the signal aborted before the connect', async () => {
    const sockets = FakeWebSocket.sockets()
    const pending = openAIRealtime({ apiKey: 'ek', socket: sockets.factory }).connect({
      signal: AbortSignal.abort(),
    })
    await expect(pending).rejects.toThrow('could not connect')
    expect(sockets.last?.readyState).toBe(3)
  })

  it('keeps the audio with no item id after an interrupt', async () => {
    const { session, socket, events } = await connect()
    const audio = { type: 'response.output_audio.delta', delta: tenthOfASecond }
    socket.receive(audio)
    session.interrupt()
    socket.receive(audio)
    expect(types(events)).toEqual(['audio', 'interrupted', 'audio'])
  })

  it('gives the partial transcript of the user, and ignores other messages', async () => {
    const { socket, events } = await connect()
    for (const message of ['null', '[1]', { type: 'rate_limits.updated' }]) socket.receive(message)
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Boo' })
    expect(events).toEqual([{ type: 'transcript', role: 'user', text: 'Boo', final: false }])
  })

  it('gives an error for text that is not JSON, an error with no details, and a failed socket', async () => {
    const { session, socket, events } = await connect()
    socket.receive('no JSON')
    socket.receive({ type: 'error' })
    socket.fail()
    expect(events).toEqual([
      { type: 'error', message: 'The server sent a message that is not JSON' },
      { type: 'error', message: 'The server sent an error' },
      { type: 'error', message: 'The realtime connection failed' },
      { type: 'close' },
    ])
    const sent = socket.sent.length
    session.sendText('Hi')
    expect(socket.sent).toHaveLength(sent)
  })

  it('names the URL without its query when the socket closes before it opens', async () => {
    const sockets = FakeWebSocket.sockets()
    const pending = geminiLive({ apiKey: 'secret', socket: sockets.factory }).connect()
    sockets.last?.close()
    await expect(pending).rejects.toThrow(/could not connect to wss:[^?]*BidiGenerateContent$/)
  })

  it('does not interrupt when no answer plays', async () => {
    const { socket, events } = await connect()
    socket.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u1' })
    expect(types(events)).toEqual(['speech-started'])
    expect(socket.sent).toHaveLength(1)
  })

  it('gives the server errors and the close', async () => {
    const { socket, events, session } = await connect()
    socket.receive({ type: 'error', error: { type: 'invalid_request_error', message: 'Bad' } })
    session.close()
    expect(events).toEqual([{ type: 'error', message: 'Bad' }, { type: 'close' }])
  })

  it('fails to connect when the socket fails', async () => {
    const sockets = FakeWebSocket.sockets()
    const pending = openAIRealtime({ apiKey: 'k', socket: sockets.factory }).connect()
    sockets.last?.fail()
    await expect(pending).rejects.toThrow(/connect/)
  })
})

describe('geminiLive', () => {
  async function connect() {
    const sockets = FakeWebSocket.sockets()
    const voice = geminiLive({
      apiKey: 'g-key',
      voice: 'Puck',
      instructions: 'Be brief.',
      socket: sockets.factory,
    })
    const pending = voice.connect()
    const socket = sockets.last
    if (!socket) throw new Error('no socket')
    socket.open()
    socket.receive({ setupComplete: {} })
    const session = await pending
    return { session, socket, events: record(session) }
  }

  it('sends the setup first, and connects on setupComplete', async () => {
    const { socket } = await connect()
    expect(socket.url).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=g-key',
    )
    expect(socket.sentJson()[0]).toEqual({
      setup: {
        model: 'models/gemini-live-2.5-flash-preview',
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
        },
        systemInstruction: { parts: [{ text: 'Be brief.' }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    })
  })

  it('sends audio at 16 kHz and text as a client turn', async () => {
    const { session, socket } = await connect()
    expect(session.inputRate).toBe(16000)
    session.sendAudio(pcm(5))
    session.sendText('Hi')
    expect(socket.sentJson().slice(1)).toEqual([
      { realtimeInput: { audio: { data: encodePcm16(pcm(5)), mimeType: 'audio/pcm;rate=16000' } } },
      { clientContent: { turns: [{ role: 'user', parts: [{ text: 'Hi' }] }], turnComplete: true } },
    ])
  })

  it('maps the server content: transcripts, audio, interrupted (barge-in) and the end of the turn', async () => {
    const { socket, events } = await connect()
    socket.receive({ serverContent: { inputTranscription: { text: 'Hello' } } })
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: tenthOfASecond } }],
        },
        outputTranscription: { text: 'Hi there' },
      },
    })
    socket.receive({ serverContent: { interrupted: true } })
    socket.receive({ serverContent: { turnComplete: true } })
    expect(types(events)).toEqual([
      'transcript',
      'audio',
      'transcript',
      'speech-started',
      'interrupted',
      'response-done',
    ])
    expect(events[0]).toEqual({ type: 'transcript', role: 'user', text: 'Hello', final: false })
    const audio = events[1]
    expect(audio?.type === 'audio' && audio.sampleRate).toBe(24000)
  })

  it('reads binary messages too', async () => {
    const { socket, events } = await connect()
    const bytes = new TextEncoder().encode(
      JSON.stringify({ serverContent: { turnComplete: true } }),
    )
    socket.receive(bytes.buffer)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(types(events)).toEqual(['response-done'])
  })

  it('interrupt on the client side only stops the output', async () => {
    const { session, socket, events } = await connect()
    session.interrupt()
    expect(types(events)).toEqual(['interrupted'])
    expect(socket.sent).toHaveLength(1)
  })

  it('sends a setup with no voice and no instructions, and reads only audio parts', async () => {
    const sockets = FakeWebSocket.sockets()
    const pending = geminiLive({ apiKey: 'k', socket: sockets.factory }).connect()
    sockets.last?.open()
    expect(sockets.last?.sentJson()).toEqual([
      {
        setup: {
          model: 'models/gemini-live-2.5-flash-preview',
          generationConfig: { responseModalities: ['AUDIO'] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      },
    ])
    sockets.last?.receive({ setupComplete: {} })
    const events = record(await pending)
    const turn = (parts: unknown) => ({ serverContent: { modelTurn: { parts } } })
    sockets.last?.receive(turn('text'))
    sockets.last?.receive(
      turn([null, { text: 'Hi' }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }]),
    )
    sockets.last?.receive({ toolCall: {} })
    expect(events).toEqual([])
  })

  it('interrupt drops the rest of the turn, and the next turn plays', async () => {
    const { session, socket, events } = await connect()
    const audio = {
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: tenthOfASecond } }] },
      },
    }
    session.interrupt()
    socket.receive(audio)
    session.interrupt()
    socket.receive(audio)
    expect(types(events)).toEqual(['interrupted', 'audio', 'interrupted'])
    socket.receive({ serverContent: { turnComplete: true } })
    socket.receive(audio)
    expect(types(events).slice(3)).toEqual(['response-done', 'audio'])
    session.interrupt()
    socket.receive({ serverContent: { interrupted: true } })
    socket.receive(audio)
    expect(types(events).slice(5)).toEqual([
      'interrupted',
      'speech-started',
      'interrupted',
      'audio',
    ])
  })
})

describe('the socket of the browser', () => {
  afterEach(() => void vi.unstubAllGlobals())

  it('reads binary messages as an ArrayBuffer, so they stay in order', () => {
    const made: { binaryType?: string }[] = []
    vi.stubGlobal(
      'WebSocket',
      class {
        binaryType = 'blob'
        constructor() {
          made.push(this)
        }
        addEventListener() {}
      },
    )
    void openAIRealtime({ apiKey: 'ek' }).connect()
    expect(made[0]?.binaryType).toBe('arraybuffer')
  })
})

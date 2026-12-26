import { describe, expect, it } from 'vitest'
import {
  FakeAmplitudeSource,
  FakeMediaStream,
  FakePeerConnection,
  FakeSpeechToText,
  FakeTextToSpeech,
  FakeWebSocket,
  RECORDED_PHRASE,
  RecordedFetch,
} from '@foreman-ts/test-support'
import {
  VoiceSession,
  encodePcm16,
  openAIRealtime,
  openAIRealtimeWebRTC,
  silentAmplitude,
} from '../src/index.ts'
import type {
  PcmMicrophone,
  PcmPlayer,
  Playback,
  RealtimeConnectOptions,
  RealtimeEvent,
  RealtimeSession,
  RealtimeVoice,
  SpeechSession,
  SpeechToText,
  TextToSpeech,
  VoiceSessionOptions,
} from '../src/index.ts'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('VoiceSession, turn by turn', () => {
  it('listens, gives the transcript, and goes back to idle', async () => {
    const stt = new FakeSpeechToText()
    const heard: string[] = []
    const voice = new VoiceSession({ stt, onTranscript: text => void heard.push(text) })
    expect(voice.state).toBe('idle')
    await voice.listen()
    expect(voice.state).toBe('listening')
    expect(voice.amplitude.level()).toBe(0.6)
    expect(await voice.stopListening()).toBe(RECORDED_PHRASE)
    expect(heard).toEqual([RECORDED_PHRASE])
    expect(voice.state).toBe('idle')
    expect(voice.amplitude.level()).toBe(0)
  })

  it('is thinking while the host makes the reply, then speaks it', async () => {
    const stt = new FakeSpeechToText()
    const tts = new FakeTextToSpeech({ autoFinish: false })
    let answer = (_reply: string) => {}
    const voice = new VoiceSession({
      stt,
      tts,
      voice: 'nova',
      onTranscript: () => new Promise<string>(resolve => (answer = resolve)),
    })
    await voice.listen()
    const stopped = voice.stopListening()
    await flush()
    expect(voice.state).toBe('thinking')
    answer('A table for two at seven.')
    await flush()
    expect(voice.state).toBe('speaking')
    expect(tts.spoken).toEqual([{ text: 'A table for two at seven.', voice: 'nova' }])
    expect(voice.amplitude.level()).toBe(0.7)
    tts.finish()
    await stopped
    expect(voice.state).toBe('idle')
  })

  it('stopListening does not wait for the spoken reply', async () => {
    const tts = new FakeTextToSpeech({ autoFinish: false })
    const voice = new VoiceSession({ stt: new FakeSpeechToText(), tts, onTranscript: () => 'Hi' })
    await voice.listen()
    expect(await voice.stopListening()).toBe(RECORDED_PHRASE)
    expect(voice.state).toBe('speaking')
    tts.finish()
    await flush()
    expect(voice.state).toBe('idle')
  })

  it('gives partial transcripts to onPartial', async () => {
    const partials: string[] = []
    const voice = new VoiceSession({
      stt: new FakeSpeechToText(),
      onPartial: t => partials.push(t.text),
    })
    await voice.listen()
    await voice.stopListening()
    expect(partials).toHaveLength(3)
  })

  it('toggles: listen, then stop; and stops the speech', async () => {
    const tts = new FakeTextToSpeech({ autoFinish: false })
    const voice = new VoiceSession({ stt: new FakeSpeechToText(), tts })
    await voice.toggle()
    expect(voice.state).toBe('listening')
    await voice.toggle()
    expect(voice.state).toBe('idle')
    void voice.speak('Hello')
    await flush()
    expect(voice.state).toBe('speaking')
    await voice.toggle()
    expect(voice.state).toBe('idle')
    expect(tts.stopped).toBe(1)
  })

  it('goes to error when the microphone fails, and reset goes back to idle', async () => {
    const voice = new VoiceSession({ stt: new FakeSpeechToText({ error: 'Permission denied' }) })
    await voice.listen()
    expect(voice.state).toBe('error')
    expect(voice.machine.error).toBe('Permission denied')
    expect(voice.error).toBe('Permission denied')
    voice.reset()
    expect(voice.error).toBeNull()
    expect(voice.state).toBe('idle')
  })

  it('fails when it has no speech-to-text adapter', async () => {
    const voice = new VoiceSession({})
    await voice.listen()
    expect(voice.machine.error).toMatch(/no speech-to-text/)
  })

  it('cancels the listening and drops the text', async () => {
    const stt = new FakeSpeechToText()
    const heard: string[] = []
    const voice = new VoiceSession({ stt, onTranscript: text => void heard.push(text) })
    await voice.listen()
    voice.cancel()
    expect(voice.state).toBe('idle')
    expect(stt.cancels).toBe(1)
    expect(heard).toEqual([])
  })

  it('stopListening waits for a listen that has not opened yet', async () => {
    const voice = new VoiceSession({ stt: new FakeSpeechToText() })
    const listening = voice.listen()
    const text = await voice.stopListening()
    await listening
    expect(text).toBe(RECORDED_PHRASE)
    expect(voice.state).toBe('idle')
  })
})

describe('VoiceSession, races and failures', () => {
  /** A text to speech that waits until the test gives the playback. */
  function slowSpeech() {
    const starts: (() => void)[] = []
    const fails: ((error: Error) => void)[] = []
    const stopped: string[] = []
    const tts: TextToSpeech = {
      speak: text =>
        new Promise((resolve, reject) => {
          const playback: Playback = {
            done: new Promise(() => {}),
            stop: () => void stopped.push(text),
            amplitude: silentAmplitude,
          }
          starts.push(() => resolve(playback))
          fails.push(reject)
        }),
    }
    return { tts, starts, fails, stopped }
  }

  it('does not play a speech that the user stopped before its audio came', async () => {
    const { tts, starts, stopped } = slowSpeech()
    const voice = new VoiceSession({ tts })
    const first = voice.speak('First')
    voice.stopSpeaking()
    expect(voice.state).toBe('idle')
    const second = voice.speak('Second')
    starts[0]?.()
    await first
    expect(stopped).toEqual(['First'])
    expect(voice.state).toBe('speaking')
    starts[1]?.()
    await flush()
    voice.stopSpeaking()
    await flush()
    expect(stopped).toEqual(['First', 'Second'])
    expect(voice.state).toBe('idle')
    void second
  })

  it('does not show the failure of a speech that the user stopped', async () => {
    const { tts, fails } = slowSpeech()
    const voice = new VoiceSession({ tts })
    const first = voice.speak('First')
    voice.stopSpeaking()
    void voice.speak('Second')
    fails[0]?.(new Error('The server is gone'))
    await first
    expect(voice.state).toBe('speaking')
  })

  it('stopListening waits for the second listen when a cancelled one opens late', async () => {
    const opens: ((session: SpeechSession) => void)[] = []
    const stt: SpeechToText = { listen: () => new Promise(resolve => opens.push(resolve)) }
    const speech = (text: string): SpeechSession => ({
      onTranscript: () => () => {},
      stop: async () => text,
      cancel: () => {},
      amplitude: silentAmplitude,
    })
    const voice = new VoiceSession({ stt })
    void voice.listen()
    voice.cancel()
    void voice.listen()
    opens[0]?.(speech('old'))
    await flush()
    const stopped = voice.stopListening()
    opens[1]?.(speech('new'))
    expect(await stopped).toBe('new')
    expect(voice.state).toBe('idle')
  })
})

describe('VoiceSession, each step at its limit', () => {
  /** A session of speech to text that the test ends. */
  function openSpeech() {
    let resolve: (text: string) => void = () => {}
    let reject: (error: Error) => void = () => {}
    const text = new Promise<string>((ok, no) => {
      resolve = ok
      reject = no
    })
    const session: SpeechSession = {
      onTranscript: () => () => {},
      stop: () => text,
      cancel: () => {},
      amplitude: silentAmplitude,
    }
    return { stt: { listen: async () => session }, resolve, reject }
  }

  it('is silent when no output has a level', () => {
    const voice = new VoiceSession({ tts: { speak: () => new Promise(() => {}) } })
    expect(voice.amplitude.level()).toBe(0)
    void voice.speak('Hello')
    expect(voice.state).toBe('speaking')
    expect(voice.amplitude.level()).toBe(0)
  })

  it('is silent while the microphone opens', () => {
    const voice = new VoiceSession({ stt: { listen: () => new Promise(() => {}) } })
    void voice.listen()
    expect(voice.state).toBe('listening')
    expect(voice.amplitude.level()).toBe(0)
  })

  it('stopListening does nothing when no microphone is open', async () => {
    const voice = new VoiceSession({ stt: openSpeech().stt })
    expect(await voice.stopListening()).toBe(null)
    expect(voice.state).toBe('idle')
  })

  it('gives no text to the host when the user cancels while the text comes', async () => {
    const { stt, resolve } = openSpeech()
    const heard: string[] = []
    const voice = new VoiceSession({ stt, onTranscript: text => void heard.push(text) })
    await voice.listen()
    const stopped = voice.stopListening()
    await flush()
    voice.cancel()
    resolve('Hi')
    expect(await stopped).toBe(null)
    expect(heard).toEqual([])
    expect(voice.state).toBe('idle')
  })

  it('shows no failure when the user cancels while the text comes', async () => {
    const { stt, reject } = openSpeech()
    const voice = new VoiceSession({ stt })
    await voice.listen()
    const stopped = voice.stopListening()
    await flush()
    voice.cancel()
    void voice.listen()
    reject(new Error('The server is gone'))
    expect(await stopped).toBe(null)
    expect(voice.state).toBe('listening')
  })

  it('does not speak the reply when the user cancels while the host works', async () => {
    const { stt, resolve } = openSpeech()
    const tts = new FakeTextToSpeech()
    let reply: (text: string) => void = () => {}
    const onTranscript = () => new Promise<string>(ok => (reply = ok))
    const voice = new VoiceSession({ stt, tts, onTranscript })
    await voice.listen()
    const stopped = voice.stopListening()
    resolve('Hi')
    await flush()
    voice.cancel()
    reply('Hello')
    expect(await stopped).toBe('Hi')
    expect(voice.state).toBe('idle')
  })

  it.each([
    ['an empty reply', '', new FakeTextToSpeech()],
    ['no speech adapter', 'Hello', undefined],
  ])('goes back to idle with %s', async (_name, reply, tts) => {
    const { stt, resolve } = openSpeech()
    const voice = new VoiceSession({ stt, ...(tts && { tts }), onTranscript: () => reply })
    await voice.listen()
    resolve('Hi')
    await voice.stopListening()
    expect(voice.state).toBe('idle')
  })

  it('fails to speak with no text-to-speech adapter', async () => {
    const voice = new VoiceSession({})
    await voice.speak('Hello')
    expect(voice.error).toMatch(/no text-to-speech adapter/)
  })

  it('does not speak while it listens, and gives the voice to the adapter', async () => {
    const asked: unknown[] = []
    const tts: TextToSpeech = {
      speak: async (text, options) => {
        asked.push([text, options])
        return { done: Promise.resolve(), stop: () => {}, amplitude: silentAmplitude }
      },
    }
    const voice = new VoiceSession({ stt: openSpeech().stt, tts, voice: 'nova' })
    await voice.speak('One')
    await voice.listen()
    await voice.speak('Two')
    expect(asked).toEqual([['One', { voice: 'nova' }]])
    expect(voice.state).toBe('listening')
    const plain = new VoiceSession({ tts })
    await plain.speak('Three')
    expect(asked[1]).toStrictEqual(['Three', {}])
  })
})

describe('VoiceSession, the end of a turn', () => {
  it('gives no empty text to the host', async () => {
    const heard: string[] = []
    const session: SpeechSession = {
      onTranscript: () => () => {},
      stop: async () => '',
      cancel: () => {},
      amplitude: silentAmplitude,
    }
    const voice = new VoiceSession({
      stt: { listen: async () => session },
      onTranscript: text => void heard.push(text),
    })
    await voice.listen()
    expect(await voice.stopListening()).toBe('')
    expect(heard).toEqual([])
    expect(voice.state).toBe('idle')
  })

  it('the end of a speech that the user stopped does not end the next one', async () => {
    const ends: (() => void)[] = []
    const tts: TextToSpeech = {
      speak: async () => {
        const done = new Promise<void>(resolve => ends.push(resolve))
        return { done, stop: () => {}, amplitude: silentAmplitude }
      },
    }
    const voice = new VoiceSession({ tts })
    const first = voice.speak('First')
    await flush()
    voice.stopSpeaking()
    const second = voice.speak('Second')
    await flush()
    ends[0]?.()
    await first
    expect(voice.state).toBe('speaking')
    ends[1]?.()
    await second
    expect(voice.state).toBe('idle')
  })
})

describe('VoiceSession, a realtime session that the test drives', () => {
  /** A realtime model that opens when the test says so. */
  function slowRealtime(media?: RealtimeSession['media']) {
    const opens: (() => void)[] = []
    const asked: (RealtimeConnectOptions | undefined)[] = []
    let emit: (event: RealtimeEvent) => void = () => {}
    let closes = 0
    const session: RealtimeSession = {
      inputRate: 24000,
      on: listener => ((emit = listener), () => {}),
      sendAudio: () => {},
      sendText: () => {},
      interrupt: () => {},
      close: () => void (closes += 1),
      ...(media && { media }),
    }
    const realtime: RealtimeVoice = {
      connect: options => {
        asked.push(options)
        return new Promise(resolve => opens.push(() => resolve(session)))
      },
    }
    return {
      realtime,
      asked,
      open: () => opens[0]?.(),
      emit: (event: RealtimeEvent) => emit(event),
      closes: () => closes,
    }
  }
  const media = { input: silentAmplitude, output: silentAmplitude }

  it('says which adapter is missing', async () => {
    const voice = new VoiceSession({})
    await voice.connect()
    expect(voice.error).toBe('The voice session has no realtime adapter')
  })

  it.each([
    ['the microphone', { pcmPlayer: fakePcm().player }],
    ['the player', { pcmMicrophone: fakePcm().microphone }],
  ])('fails to connect without %s', async (_name, options) => {
    const model = slowRealtime()
    const voice = new VoiceSession({ realtime: model.realtime, ...options })
    const connecting = voice.connect()
    model.open()
    await connecting
    expect(voice.error).toBe('The voice session needs a PCM microphone and a PCM player')
    expect(model.closes()).toBe(1)
  })

  it('gives the played time of the player to the model, and only when it has a player', async () => {
    const model = slowRealtime(media)
    void new VoiceSession({ realtime: model.realtime, pcmPlayer: fakePcm().player }).connect()
    void new VoiceSession({ realtime: model.realtime }).connect()
    expect(model.asked[0]?.playedMs?.()).toBe(50)
    expect(model.asked[1]).toEqual({})
  })

  it('connects one time only', async () => {
    const model = slowRealtime(media)
    const voice = new VoiceSession({ realtime: model.realtime })
    const connecting = voice.connect()
    await voice.connect()
    expect(model.asked).toHaveLength(1)
    model.open()
    await connecting
    expect(voice.state).toBe('listening')
  })

  it('closes a session that opens after the user cancelled', async () => {
    const model = slowRealtime(media)
    const voice = new VoiceSession({ realtime: model.realtime })
    const connecting = voice.connect()
    voice.cancel()
    model.open()
    await connecting
    expect(model.closes()).toBe(1)
    expect(voice.state).toBe('idle')
  })

  it('stops a microphone that opens after the user cancelled', async () => {
    const model = slowRealtime()
    const pcm = fakePcm()
    let allow = () => {}
    const allowed = new Promise<void>(resolve => (allow = resolve))
    const voice = new VoiceSession({
      realtime: model.realtime,
      pcmPlayer: pcm.player,
      pcmMicrophone: {
        start: async (rate, onChunk) => {
          await allowed
          return pcm.microphone.start(rate, onChunk)
        },
      },
    })
    const connecting = voice.connect()
    model.open()
    await flush()
    voice.cancel()
    void voice.connect()
    allow()
    await connecting
    expect(pcm.stopped()).toBe(true)
    expect(voice.state).toBe('connecting')
  })

  it('shows no failure of a connect that the user cancelled', async () => {
    let refuse: (error: Error) => void = () => {}
    const realtime: RealtimeVoice = {
      connect: () => new Promise((_resolve, reject) => (refuse = reject)),
    }
    const voice = new VoiceSession({ realtime })
    const first = voice.connect()
    const refuseFirst = refuse
    voice.cancel()
    void voice.connect()
    refuseFirst(new Error('Refused'))
    await first
    expect(voice.state).toBe('connecting')
  })

  async function call() {
    const model = slowRealtime(media)
    const heard: string[] = []
    const voice = new VoiceSession({
      realtime: model.realtime,
      onTranscript: text => void heard.push(text),
    })
    const connecting = voice.connect()
    model.open()
    await connecting
    return { ...model, voice, heard }
  }

  it('keeps its state on an event that does not fit the turn', async () => {
    const { voice, emit } = await call()
    emit({ type: 'speech-started' })
    emit({ type: 'interrupted' })
    emit({ type: 'output-stopped' })
    emit({ type: 'response-done' })
    expect(voice.state).toBe('listening')
    expect(voice.bargeIns).toBe(0)
    emit({ type: 'output-started' })
    emit({ type: 'output-started' })
    emit({ type: 'speech-stopped' })
    expect(voice.state).toBe('speaking')
  })

  it('listens again when the answer has no audio', async () => {
    const { voice, emit } = await call()
    emit({ type: 'speech-stopped' })
    expect(voice.state).toBe('thinking')
    emit({ type: 'response-done' })
    expect(voice.state).toBe('listening')
  })

  it('gives only the final words of the user to the host', async () => {
    const { heard, emit } = await call()
    emit({ type: 'transcript', role: 'user', text: 'H', final: false })
    emit({ type: 'transcript', role: 'assistant', text: 'Hello', final: true })
    emit({ type: 'transcript', role: 'user', text: 'Hi', final: true })
    expect(heard).toEqual(['Hi'])
  })

  it('stays in error when the server closes after an error, and ignores later events', async () => {
    const { voice, emit } = await call()
    emit({ type: 'error', message: 'Bad' })
    emit({ type: 'close' })
    emit({ type: 'output-started' })
    expect(voice.state).toBe('error')
    expect(voice.error).toBe('Bad')
  })
})

/** A PCM microphone and player that the test drives. */
function fakePcm() {
  const chunks: Int16Array[] = []
  const micLevel = new FakeAmplitudeSource(0.4)
  const outLevel = new FakeAmplitudeSource(0.9)
  let rate = 0
  let stopped = false
  const microphone: PcmMicrophone = {
    async start(sampleRate, onChunk) {
      rate = sampleRate
      chunks.push(new Int16Array(0))
      onChunk(Int16Array.from([7, 8]))
      return { amplitude: micLevel, stop: () => void (stopped = true) }
    },
  }
  const queued: Int16Array[] = []
  const idle = new Set<() => void>()
  let cleared = 0
  const player: PcmPlayer = {
    amplitude: outLevel,
    enqueue: pcm => void queued.push(pcm),
    clear: () => {
      cleared += 1
      queued.length = 0
    },
    playedMs: () => 50,
    get playing() {
      return queued.length > 0
    },
    onIdle: listener => (idle.add(listener), () => idle.delete(listener)),
    close: () => {},
  }
  const drain = () => {
    queued.length = 0
    for (const listener of [...idle]) listener()
  }
  return {
    microphone,
    player,
    queued,
    drain,
    rate: () => rate,
    cleared: () => cleared,
    stopped: () => stopped,
  }
}

describe('VoiceSession, duplex', () => {
  async function connect(options: VoiceSessionOptions = {}) {
    const sockets = FakeWebSocket.sockets()
    const pcm = fakePcm()
    const voice = new VoiceSession({
      ...options,
      realtime: openAIRealtime({ apiKey: 'ek', socket: sockets.factory }),
      pcmMicrophone: pcm.microphone,
      pcmPlayer: pcm.player,
    })
    const connecting = voice.connect()
    expect(voice.state).toBe('connecting')
    sockets.last?.open()
    await connecting
    const socket = sockets.last
    if (!socket) throw new Error('no socket')
    return { voice, socket, pcm }
  }
  const audio = encodePcm16(new Int16Array(2400))

  it('connects, streams the microphone at the rate of the model, and listens', async () => {
    const { voice, socket, pcm } = await connect()
    expect(voice.state).toBe('listening')
    expect(voice.machine.duplex).toBe(true)
    expect(pcm.rate()).toBe(24000)
    expect(socket.sentJson()[1]).toEqual({
      type: 'input_audio_buffer.append',
      audio: encodePcm16(Int16Array.from([7, 8])),
    })
    expect(voice.amplitude.level()).toBe(0.4)
  })

  it('thinks after the user stops, speaks the answer audio, and listens again', async () => {
    const { voice, socket, pcm } = await connect()
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    socket.receive({ type: 'input_audio_buffer.speech_stopped' })
    expect(voice.state).toBe('thinking')
    socket.receive({ type: 'response.created', response: { id: 'r1' } })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: audio })
    expect(voice.state).toBe('speaking')
    expect(pcm.queued).toHaveLength(1)
    expect(voice.amplitude.level()).toBe(0.9)
    socket.receive({ type: 'response.done', response: { id: 'r1' } })
    expect(voice.state).toBe('speaking')
    pcm.drain()
    expect(voice.state).toBe('listening')
  })

  it('barge-in: the user speaks over the answer; the output stops and it listens', async () => {
    const { voice, socket, pcm } = await connect()
    socket.receive({ type: 'response.created', response: { id: 'r1' } })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: audio })
    expect(voice.state).toBe('speaking')
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    expect(voice.state).toBe('listening')
    expect(voice.machine.bargeIns).toBe(1)
    expect(voice.bargeIns).toBe(1)
    expect(pcm.cleared()).toBe(1)
    expect(socket.sentJson().at(-1)).toEqual({
      type: 'conversation.item.truncate',
      item_id: 'a1',
      content_index: 0,
      audio_end_ms: 50,
    })
  })

  it('barge-in from the button: interrupt stops the answer', async () => {
    const { voice, socket } = await connect()
    socket.receive({ type: 'response.output_audio.delta', item_id: 'a1', delta: audio })
    voice.interrupt()
    expect(voice.state).toBe('listening')
  })

  it('disconnects, and closes the microphone and the socket', async () => {
    const { voice, socket, pcm } = await connect()
    voice.disconnect()
    expect(voice.state).toBe('idle')
    expect(pcm.stopped()).toBe(true)
    expect(socket.readyState).toBe(3)
  })

  it('goes to error on a server error, and to idle when the server closes', async () => {
    const first = await connect()
    first.socket.receive({ type: 'error', error: { message: 'Session expired' } })
    expect(first.voice.state).toBe('error')
    expect(first.voice.machine.error).toBe('Session expired')
    const second = await connect()
    second.socket.close()
    expect(second.voice.state).toBe('idle')
  })

  it('ends an answer with no audio, and an answer that played before its end', async () => {
    const { voice, socket, pcm } = await connect()
    socket.receive({ type: 'input_audio_buffer.speech_stopped' })
    socket.receive({ type: 'response.done' })
    expect(voice.state).toBe('listening')
    socket.receive({ type: 'response.output_audio.delta', item_id: 'item_1', delta: audio })
    pcm.drain()
    expect(voice.state).toBe('speaking')
    socket.receive({ type: 'response.done' })
    expect(voice.state).toBe('listening')
  })

  it('goes to error when onTranscript fails', async () => {
    const { voice, socket } = await connect({
      onTranscript: async () => {
        throw new Error('The chat is closed')
      },
    })
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Hi',
    })
    await flush()
    expect(voice.state).toBe('error')
    expect(voice.error).toBe('The chat is closed')
  })

  it('fails to connect with no realtime adapter', async () => {
    const voice = new VoiceSession({})
    await voice.connect()
    expect(voice.state).toBe('error')
  })
})

describe('VoiceSession, duplex over WebRTC', () => {
  async function connect() {
    const connections = FakePeerConnection.connections()
    const microphone = new FakeMediaStream()
    const remote = new FakeMediaStream()
    const levels = new Map<unknown, FakeAmplitudeSource>([
      [microphone, new FakeAmplitudeSource(0.3)],
      [remote, new FakeAmplitudeSource(0.9)],
    ])
    const voice = new VoiceSession({
      realtime: openAIRealtimeWebRTC({
        apiKey: 'ek',
        fetch: new RecordedFetch([{ body: 'v=0', status: 201 }]).fetch,
        peerConnection: connections.factory,
        getUserMedia: async () => microphone,
        analyse: stream => {
          const source = levels.get(stream) ?? new FakeAmplitudeSource()
          return {
            level: () => source.level(),
            bands: (count: number) => source.bands(count),
            waveform: (count: number) => source.waveform(count),
            close: () => {},
          }
        },
        play: () => () => {},
      }),
    })
    const connecting = voice.connect()
    const pc = await connections.next()
    await pc.answered()
    pc.channel?.open()
    await connecting
    pc.remoteTrack(remote)
    const channel = pc.channel
    if (!channel) throw new Error('no channel')
    return { voice, pc, channel, microphone }
  }

  it('connects with no PCM microphone and no PCM player, and listens', async () => {
    const { voice } = await connect()
    expect(voice.state).toBe('listening')
    expect(voice.amplitude.level()).toBe(0.3)
  })

  it('speaks while the remote track plays, and listens when it stops', async () => {
    const { voice, channel } = await connect()
    channel.receive({ type: 'input_audio_buffer.speech_stopped' })
    expect(voice.state).toBe('thinking')
    channel.receive({ type: 'response.created' })
    channel.receive({ type: 'output_audio_buffer.started' })
    expect(voice.state).toBe('speaking')
    expect(voice.amplitude.level()).toBe(0.9)
    channel.receive({ type: 'response.done' })
    expect(voice.state).toBe('speaking')
    channel.receive({ type: 'output_audio_buffer.stopped' })
    expect(voice.state).toBe('listening')
  })

  it('barge-in: the server clears the output, and it listens', async () => {
    const { voice, channel } = await connect()
    channel.receive({ type: 'output_audio_buffer.started' })
    channel.receive({ type: 'input_audio_buffer.speech_started' })
    channel.receive({ type: 'output_audio_buffer.cleared' })
    expect(voice.state).toBe('listening')
    expect(voice.bargeIns).toBe(1)
  })

  it('disconnects, and stops the microphone track and the call', async () => {
    const { voice, pc, microphone } = await connect()
    voice.disconnect()
    expect(voice.state).toBe('idle')
    expect(pc.closed).toBe(true)
    expect(microphone.stopped).toBe(true)
  })
})

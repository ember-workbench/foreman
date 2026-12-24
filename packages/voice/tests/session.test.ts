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

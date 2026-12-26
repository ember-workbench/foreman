import { describe, expect, it } from 'vitest'
import {
  FakeAmplitudeSource,
  FakeMediaStream,
  FakePeerConnection,
  RecordedFetch,
} from '@foreman-ts/test-support'
import { VoiceHttpError, openAIRealtimeWebRTC } from '../src/index.ts'
import type { RealtimeEvent } from '../src/index.ts'

const ANSWER_SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n'

function setup(status = 201) {
  const connections = FakePeerConnection.connections()
  const microphone = new FakeMediaStream()
  const remote = new FakeMediaStream()
  const fetch = new RecordedFetch([
    { body: status === 201 ? ANSWER_SDP : 'bad key', status, headers: {} },
  ])
  const analysed: unknown[] = []
  const played: unknown[] = []
  const stopPlays: unknown[] = []
  const levels = new Map<unknown, FakeAmplitudeSource>([
    [microphone, new FakeAmplitudeSource(0.3)],
    [remote, new FakeAmplitudeSource(0.9)],
  ])
  const voice = openAIRealtimeWebRTC({
    apiKey: 'ek_123',
    voice: 'marin',
    instructions: 'Be brief.',
    fetch: fetch.fetch,
    peerConnection: connections.factory,
    getUserMedia: async () => microphone,
    analyse: stream => {
      analysed.push(stream)
      const source = levels.get(stream) ?? new FakeAmplitudeSource()
      return {
        level: () => source.level(),
        bands: (count: number) => source.bands(count),
        waveform: (count: number) => source.waveform(count),
        close: () => {},
      }
    },
    play: stream => {
      played.push(stream)
      return () => stopPlays.push(stream)
    },
  })
  return { connections, microphone, remote, fetch, voice, analysed, played, stopPlays }
}

/** Connects: the answer comes back, and the data channel opens. */
async function connect() {
  const parts = setup()
  const pending = parts.voice.connect()
  const pc = await parts.connections.next()
  await pc.answered()
  pc.channel?.open()
  const session = await pending
  const events: RealtimeEvent[] = []
  session.on(event => events.push(event))
  return { ...parts, pc, session, events }
}

const types = (events: RealtimeEvent[]) => events.map(event => event.type)

describe('openAIRealtimeWebRTC', () => {
  it('adds the microphone and the data channel before the offer, then posts the SDP offer', async () => {
    const { pc, fetch, microphone } = await connect()
    expect(pc.calls).toEqual([
      'addTrack',
      'createDataChannel oai-events',
      'createOffer',
      'setLocalDescription offer',
      'setRemoteDescription answer',
    ])
    expect(pc.tracks).toEqual(microphone.getTracks())
    expect(fetch.requests).toEqual([
      {
        url: 'https://api.openai.com/v1/realtime/calls',
        method: 'POST',
        headers: { authorization: 'Bearer ek_123', 'content-type': 'application/sdp' },
        body: pc.offerSdp,
      },
    ])
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: ANSWER_SDP })
  })

  it('sends session.update on the data channel when it opens', async () => {
    const { pc } = await connect()
    expect(pc.channel?.sentJson()[0]).toEqual({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: 'Be brief.',
        audio: {
          input: {
            turn_detection: { type: 'server_vad' },
            transcription: { model: 'gpt-4o-mini-transcribe' },
          },
          output: { voice: 'marin' },
        },
      },
    })
  })

  it('plays the remote audio track and reads its level as the output amplitude', async () => {
    const { pc, session, remote, played, analysed, microphone } = await connect()
    expect(session.media?.output.level()).toBe(0)
    pc.remoteTrack(remote)
    expect(played).toEqual([remote])
    expect(analysed).toEqual([microphone, remote])
    expect(session.media?.output.level()).toBe(0.9)
    expect(session.media?.input.level()).toBe(0.3)
  })

  it('maps the events of the data channel, with the output buffer events of WebRTC', async () => {
    const { pc, events } = await connect()
    const channel = pc.channel
    channel?.receive({ type: 'input_audio_buffer.speech_started' })
    channel?.receive({ type: 'input_audio_buffer.speech_stopped' })
    channel?.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Hello',
    })
    channel?.receive({ type: 'response.created' })
    channel?.receive({ type: 'output_audio_buffer.started' })
    channel?.receive({ type: 'response.output_audio_transcript.delta', delta: 'Hi' })
    channel?.receive({ type: 'response.done' })
    channel?.receive({ type: 'output_audio_buffer.stopped' })
    channel?.receive({ type: 'output_audio_buffer.cleared' })
    expect(events).toEqual([
      { type: 'speech-started' },
      { type: 'speech-stopped' },
      { type: 'transcript', role: 'user', text: 'Hello', final: true },
      { type: 'output-started' },
      { type: 'transcript', role: 'assistant', text: 'Hi', final: false },
      { type: 'response-done' },
      { type: 'output-stopped' },
      { type: 'interrupted' },
    ])
  })

  it('on interrupt, cancels the active response and clears the output buffer', async () => {
    const { pc, session } = await connect()
    pc.channel?.receive({ type: 'response.created' })
    session.interrupt()
    expect(pc.channel?.sentJson().slice(1)).toEqual([
      { type: 'response.cancel' },
      { type: 'output_audio_buffer.clear' },
    ])
    pc.channel?.receive({ type: 'response.done' })
    session.interrupt()
    expect(pc.channel?.sentJson().slice(3)).toEqual([{ type: 'output_audio_buffer.clear' }])
  })

  it('sends text as a user message and asks for a response', async () => {
    const { pc, session } = await connect()
    session.sendText('Book a table')
    expect(pc.channel?.sentJson().slice(1)).toEqual([
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Book a table' }],
        },
      },
      { type: 'response.create' },
    ])
  })

  it('on close, closes the connection, stops the microphone and the output, and gives close', async () => {
    const { pc, session, events, microphone, remote, stopPlays } = await connect()
    pc.remoteTrack(remote)
    session.close()
    expect(pc.closed).toBe(true)
    expect(microphone.stopped).toBe(true)
    expect(stopPlays).toEqual([remote])
    expect(types(events)).toEqual(['close'])
  })

  it('fails with a VoiceHttpError when the server refuses the offer, and frees the microphone', async () => {
    const { voice, connections, microphone } = setup(401)
    const pending = voice.connect()
    const failure = expect(pending).rejects.toBeInstanceOf(VoiceHttpError)
    await connections.next()
    await failure
    expect(connections.last?.closed).toBe(true)
    expect(microphone.stopped).toBe(true)
  })

  it('sends no PCM over the data channel: the microphone track carries the audio', async () => {
    const { pc, session } = await connect()
    const sent = pc.channel?.sent.length
    session.sendAudio(Int16Array.from([1, 2]))
    expect(pc.channel?.sent.length).toBe(sent)
  })

  it('plays only the first remote track', async () => {
    const { pc, remote, played, stopPlays, session } = await connect()
    pc.remoteTrack(remote)
    pc.remoteTrack(new FakeMediaStream())
    expect(played).toEqual([remote])
    session.close()
    session.close()
    expect(stopPlays).toEqual([remote])
  })

  it('sends nothing on a channel that closed, and gives one close', async () => {
    const { pc, session, events } = await connect()
    pc.channel?.close()
    const sent = pc.channel?.sent.length
    session.sendText('Hi')
    session.close()
    expect(pc.channel?.sent).toHaveLength(sent ?? -1)
    expect(types(events)).toEqual(['close'])
  })

  it('cancels no answer before the server makes one', async () => {
    const { pc, session } = await connect()
    pc.channel?.receive({ type: 'session.created' })
    session.interrupt()
    expect(pc.channel?.sentJson().slice(1)).toEqual([{ type: 'output_audio_buffer.clear' }])
  })

  it('stops the microphone when the browser has no WebRTC', async () => {
    const microphone = new FakeMediaStream()
    const voice = openAIRealtimeWebRTC({
      apiKey: 'ek_123',
      getUserMedia: async () => microphone,
      peerConnection: () => {
        throw new Error('WebRTC is off')
      },
    })
    await expect(voice.connect()).rejects.toThrow('WebRTC is off')
    expect(microphone.stopped).toBe(true)
  })

  it('stops the microphone and closes the call when the level of the microphone fails', async () => {
    const connections = FakePeerConnection.connections()
    const microphone = new FakeMediaStream()
    const voice = openAIRealtimeWebRTC({
      apiKey: 'ek_123',
      getUserMedia: async () => microphone,
      peerConnection: connections.factory,
      analyse: () => {
        throw new Error('No audio context')
      },
    })
    await expect(voice.connect()).rejects.toThrow('No audio context')
    expect(microphone.stopped).toBe(true)
    expect(connections.last?.closed).toBe(true)
  })

  it('fails when the signal aborts while the data channel opens', async () => {
    const { voice, connections, microphone } = setup()
    const abort = new AbortController()
    const pending = voice.connect({ signal: abort.signal })
    const pc = await connections.next()
    await pc.answered()
    abort.abort(new Error('The user left'))
    await expect(pending).rejects.toThrow('The user left')
    expect(pc.closed).toBe(true)
    expect(microphone.stopped).toBe(true)
  })

  it('makes no offer when the signal aborted before the connect', async () => {
    const { voice, connections, fetch, microphone } = setup()
    const pending = voice.connect({ signal: AbortSignal.abort(new Error('Too late')) })
    await expect(pending).rejects.toThrow('Too late')
    expect(connections.last?.calls).not.toContain('createOffer')
    expect(fetch.requests).toEqual([])
    expect(microphone.stopped).toBe(true)
  })

  it('gives close when the signal aborts an open call', async () => {
    const { voice, connections } = setup()
    const abort = new AbortController()
    const pending = voice.connect({ signal: abort.signal })
    const pc = await connections.next()
    await pc.answered()
    pc.channel?.open()
    const session = await pending
    const events: RealtimeEvent[] = []
    session.on(event => events.push(event))
    abort.abort()
    expect(types(events)).toEqual(['close'])
  })
})

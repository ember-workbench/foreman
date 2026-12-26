// OpenAI Realtime over WebRTC (ADR 0163). The microphone is a media track of the call, the
// answer comes back as a remote audio track, and the events go over the `oai-events` data
// channel. The SDP offer goes to the server over HTTP, and the answer SDP comes back. The
// session carries its audio itself, so it gives `media` and sends no PCM16.
import { onAbort } from './abort'
import { mediaStreamAmplitude, silentAmplitude, switchAmplitude } from './amplitude'
import type { AmplitudeSource, ClosableAmplitude } from './amplitude'
import { VoiceHttpError } from './http'
import { Listeners } from './listeners'
import { openAIEvent, openAISessionUpdate, openAIText, readMessage } from './realtime'
import type { Json, OpenAISessionOptions, RealtimeEvent, RealtimeVoice } from './realtime'
import type { Fetch } from './types'

/** The members of a media stream that the adapter uses. */
export interface MediaStreamLike {
  getTracks(): { stop(): void }[]
}

/** The members of a WebRTC data channel that the adapter uses. */
export interface DataChannelLike {
  readonly readyState: string
  send(data: string): void
  close(): void
  addEventListener(
    type: 'open' | 'close' | 'message',
    listener: (event: { data?: unknown }) => void,
  ): void
}

/** The members of an RTCPeerConnection that the adapter uses. */
export interface PeerConnectionLike {
  addTrack(track: { stop(): void }, stream: MediaStreamLike): unknown
  createDataChannel(label: string): DataChannelLike
  createOffer(): Promise<{ type: RTCSdpType; sdp?: string }>
  setLocalDescription(description: { type: RTCSdpType; sdp?: string }): Promise<void>
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<void>
  addEventListener(
    type: 'track',
    listener: (event: { streams: readonly MediaStreamLike[] }) => void,
  ): void
  close(): void
}

export interface OpenAIRealtimeWebRTCOptions extends OpenAISessionOptions {
  /**
   * An ephemeral client secret (`ek_…`) that your server makes. The model of the call comes
   * from it. Do not put a real key in a page.
   */
  apiKey: string
  /** The URL of the calls endpoint, for a proxy. The default is the OpenAI endpoint. */
  url?: string
  fetch?: Fetch
  /** Makes the peer connection. The default is `new RTCPeerConnection()`. */
  peerConnection?: () => PeerConnectionLike
  /** Opens the microphone. The default is `navigator.mediaDevices.getUserMedia`. */
  getUserMedia?: (constraints: { audio: true }) => Promise<MediaStreamLike>
  /** An amplitude source on a stream. The default is a Web Audio analyser. */
  analyse?: (stream: MediaStreamLike) => ClosableAmplitude
  /** Plays the remote audio, and gives a function that stops it. The default is an audio element. */
  play?: (stream: MediaStreamLike) => () => void
}

const OPENAI_CALLS_URL = 'https://api.openai.com/v1/realtime/calls'

function browserAnalyse(): (stream: MediaStreamLike) => ClosableAmplitude {
  let context: AudioContext | null = null
  return stream => {
    if (!(stream instanceof MediaStream)) return { ...silentAmplitude, close: () => {} }
    context ??= new AudioContext()
    const amplitude = mediaStreamAmplitude(context, stream)
    return {
      ...amplitude,
      close: () => {
        amplitude.close()
        void context?.close()
        context = null
      },
    }
  }
}

/** An RTCPeerConnection of the browser, with the members that the adapter uses. */
function browserPeerConnection(): PeerConnectionLike {
  const pc = new RTCPeerConnection()
  return {
    addTrack: (track, stream) =>
      track instanceof MediaStreamTrack && stream instanceof MediaStream
        ? pc.addTrack(track, stream)
        : null,
    createDataChannel: label => pc.createDataChannel(label),
    createOffer: () => pc.createOffer(),
    setLocalDescription: description => pc.setLocalDescription(description),
    setRemoteDescription: description => pc.setRemoteDescription(description),
    addEventListener: (_type, listener) => pc.addEventListener('track', event => listener(event)),
    close: () => pc.close(),
  }
}

const browserPlay = (stream: MediaStreamLike): (() => void) => {
  if (!(stream instanceof MediaStream)) return () => {}
  const audio = new Audio()
  audio.autoplay = true
  audio.srcObject = stream
  return () => {
    audio.pause()
    audio.srcObject = null
  }
}

/** The event of a message of the data channel, or null. */
function callEvent(message: Json): RealtimeEvent | null {
  switch (message['type']) {
    case 'input_audio_buffer.speech_started':
      // The server cuts the remote audio itself, and sends output_audio_buffer.cleared.
      return { type: 'speech-started' }
    case 'response.done':
      return { type: 'response-done' }
    case 'output_audio_buffer.started':
      return { type: 'output-started' }
    case 'output_audio_buffer.stopped':
      return { type: 'output-stopped' }
    case 'output_audio_buffer.cleared':
      return { type: 'interrupted' }
    default:
      return openAIEvent(message)
  }
}

/**
 * Makes the peer connection and the level of the microphone. When one of them fails (no WebRTC,
 * no audio context), it stops the microphone and closes the connection.
 */
function connectionFor(
  microphone: MediaStreamLike,
  make: () => PeerConnectionLike,
  analyse: (stream: MediaStreamLike) => ClosableAmplitude,
): { pc: PeerConnectionLike; input: ClosableAmplitude } {
  let pc: PeerConnectionLike | null = null
  try {
    pc = make()
    return { pc, input: analyse(microphone) }
  } catch (error) {
    for (const track of microphone.getTracks()) track.stop()
    pc?.close()
    throw error
  }
}

/** Plays the first remote track of the call, and gives its level. */
function remoteAudio(
  pc: PeerConnectionLike,
  analyse: (stream: MediaStreamLike) => ClosableAmplitude,
  play: (stream: MediaStreamLike) => () => void,
): { amplitude: AmplitudeSource; stop: () => void } {
  let output: ClosableAmplitude | null = null
  let stopPlay: (() => void) | null = null
  pc.addEventListener('track', event => {
    const stream = event.streams[0]
    if (!stream || output) return
    output = analyse(stream)
    stopPlay = play(stream)
  })
  return {
    amplitude: switchAmplitude(() => output ?? silentAmplitude),
    stop: () => {
      stopPlay?.()
      output?.close()
    },
  }
}

/** Sends messages over the channel while it is open. */
const sendJson = (channel: DataChannelLike) => (message: Json) => {
  if (channel.readyState === 'open') channel.send(JSON.stringify(message))
}

/** Resolves when the channel opens. `end` runs when the channel closes or the signal aborts. */
function channelOpened(
  channel: DataChannelLike,
  signal: AbortSignal | undefined,
  end: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    channel.addEventListener('open', () => resolve())
    channel.addEventListener('close', () => {
      reject(new Error('The realtime data channel closed before it opened'))
      end()
    })
    onAbort(signal, () => {
      reject(signal?.reason)
      end()
    })
  })
}

/** OpenAI Realtime over WebRTC, with server voice detection and barge-in. */
export function openAIRealtimeWebRTC(options: OpenAIRealtimeWebRTCOptions): RealtimeVoice {
  const fetch = options.fetch ?? globalThis.fetch
  const url = options.url ?? OPENAI_CALLS_URL
  const makeConnection = options.peerConnection ?? browserPeerConnection
  const getUserMedia =
    options.getUserMedia ?? (constraints => navigator.mediaDevices.getUserMedia(constraints))
  const analyse = options.analyse ?? browserAnalyse()
  const play = options.play ?? browserPlay
  /** Posts the SDP offer, and gives the SDP answer of the server. */
  const answerOf = async (offer: string, signal: AbortSignal | undefined): Promise<string> => {
    const response = await fetch(url, {
      method: 'POST',
      body: offer,
      headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/sdp' },
      ...(signal && { signal }),
    })
    const sdp = await response.text()
    if (!response.ok) throw new VoiceHttpError(response.status, sdp, url)
    return sdp
  }
  return {
    async connect({ signal } = {}) {
      const microphone = await getUserMedia({ audio: true })
      const { pc, input } = connectionFor(microphone, makeConnection, analyse)
      const events = new Listeners<RealtimeEvent>()
      const remote = remoteAudio(pc, analyse, play)
      let closed = false
      /** The answer that the server makes now, between response.created and response.done. */
      let responseActive = false

      const release = () => {
        if (closed) return
        closed = true
        for (const track of microphone.getTracks()) track.stop()
        remote.stop()
        input.close()
        pc.close()
      }
      const end = () => {
        if (closed) return
        release()
        events.emit({ type: 'close' })
        events.clear()
      }

      for (const track of microphone.getTracks()) pc.addTrack(track, microphone)
      // The data channel must exist before the offer, or the SDP has no data channel.
      const channel = pc.createDataChannel('oai-events')
      const send = sendJson(channel)
      const opened = channelOpened(channel, signal, end)
      // A failure before the answer closes the channel; `connect` gives that failure instead.
      opened.catch(() => undefined)
      channel.addEventListener('message', event =>
        readMessage(event.data, events, message => {
          if (message['type'] === 'response.created') responseActive = true
          if (message['type'] === 'response.done') responseActive = false
          const mapped = callEvent(message)
          if (mapped) events.emit(mapped)
        }),
      )

      try {
        signal?.throwIfAborted()
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        const sdp = await answerOf(offer.sdp ?? '', signal)
        await pc.setRemoteDescription({ type: 'answer', sdp })
        await opened
      } catch (error) {
        release()
        throw error
      }
      send(openAISessionUpdate(options))

      return {
        // The microphone track carries the audio, so `sendAudio` sends nothing.
        inputRate: 0,
        media: { input, output: remote.amplitude },
        on: listener => events.add(listener),
        sendAudio: () => {},
        sendText: text => openAIText(text).forEach(send),
        interrupt: () => {
          if (responseActive) send({ type: 'response.cancel' })
          send({ type: 'output_audio_buffer.clear' })
        },
        close: end,
      }
    },
  }
}

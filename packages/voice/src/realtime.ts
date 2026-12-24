// The realtime duplex adapters: OpenAI Realtime and Gemini Live, over a WebSocket (ADR 0005,
// ADR 0036). The microphone sends PCM16 all the time, and the model answers with PCM16. When
// the user speaks over the answer (barge-in), the adapter gives `interrupted`, and the host
// stops the output.
import { onAbort } from './abort'
import type { AmplitudeSource } from './amplitude'
import { Listeners } from './listeners'

/** The members of a WebSocket that the adapters use. */
export interface WebSocketLike {
  readonly readyState: number
  /** Text for the JSON messages, binary for audio (Deepgram live). */
  send(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: { data?: unknown }) => void,
  ): void
}

/** Makes a WebSocket. The default is `new WebSocket(url, protocols)`. Tests give a fake. */
export type WebSocketFactory = (url: string, protocols?: string[]) => WebSocketLike

export const browserSocket: WebSocketFactory = (url, protocols) => {
  const socket = new WebSocket(url, protocols)
  // Gemini Live sends binary messages. A Blob gives its text later, and not always in order.
  socket.binaryType = 'arraybuffer'
  return socket
}

/** An event of a realtime session. */
export type RealtimeEvent =
  /** The user starts to speak. */
  | { type: 'speech-started' }
  /** The user stops speaking. */
  | { type: 'speech-stopped' }
  | { type: 'transcript'; role: 'user' | 'assistant'; text: string; final: boolean }
  /** A piece of the answer, as PCM16 mono samples. */
  | { type: 'audio'; pcm: Int16Array; sampleRate: number }
  /** Barge-in: stop the output now, and drop the audio that waits. */
  | { type: 'interrupted' }
  /** WebRTC: the remote audio track starts to play the answer. */
  | { type: 'output-started' }
  /** WebRTC: the remote audio track played all of the answer. */
  | { type: 'output-stopped' }
  /** The model ends its answer. Audio can still play. */
  | { type: 'response-done' }
  | { type: 'error'; message: string }
  | { type: 'close' }

/** An open realtime session. */
export interface RealtimeSession {
  /** The sample rate of the microphone audio that `sendAudio` takes. */
  readonly inputRate: number
  on(listener: (event: RealtimeEvent) => void): () => void
  /** Sends PCM16 mono samples of the microphone, at `inputRate`. */
  sendAudio(pcm: Int16Array): void
  sendText(text: string): void
  /** Barge-in from the client (for example a button): stops the answer. */
  interrupt(): void
  close(): void
  /**
   * The audio of a session that carries the audio itself (WebRTC): the level of the
   * microphone and of the remote audio. A session with no media (WebSocket) sends and gets
   * PCM16, and the host gives the PCM microphone and the PCM player.
   */
  readonly media?: { input: AmplitudeSource; output: AmplitudeSource }
}

export interface RealtimeConnectOptions {
  signal?: AbortSignal
  /** The milliseconds of the current answer that the output played. For barge-in. */
  playedMs?: () => number
}

/** A realtime duplex model. */
export interface RealtimeVoice {
  connect(options?: RealtimeConnectOptions): Promise<RealtimeSession>
}

// ---- PCM16 ----

/** PCM16 samples (little-endian) as base64. */
export function encodePcm16(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.length * 2)
  const view = new DataView(bytes.buffer)
  pcm.forEach((sample, index) => view.setInt16(index * 2, sample, true))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** base64 PCM16 (little-endian) as samples. */
export function decodePcm16(base64: string): Int16Array {
  const binary = atob(base64)
  const view = new DataView(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i))
  return Int16Array.from({ length: Math.floor(binary.length / 2) }, (_, i) =>
    view.getInt16(i * 2, true),
  )
}

// ---- The shared socket part ----

export type Json = Record<string, unknown>

export const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The text of a message: at once for text and bytes, later for a Blob. */
export function messageText(data: unknown, use: (text: string) => void): void {
  if (typeof data === 'string') use(data)
  else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data))
    use(new TextDecoder().decode(data))
  else if (typeof Blob !== 'undefined' && data instanceof Blob) void data.text().then(use)
}

interface Wire {
  socket: WebSocketLike
  events: Listeners<RealtimeEvent>
  send(message: Json): void
}

/**
 * Opens the socket. `ready` decides when the session is open: at once on open, or on a
 * message. `handle` maps each message of the server.
 */
function openSocket(
  factory: WebSocketFactory,
  url: string,
  protocols: string[] | undefined,
  signal: AbortSignal | undefined,
  setup: (wire: Wire, ready: () => void) => void,
  handle: (message: Json, wire: Wire, ready: () => void) => void,
): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const socket = factory(url, protocols)
    const events = new Listeners<RealtimeEvent>()
    const wire: Wire = {
      socket,
      events,
      send: message => {
        if (socket.readyState === 1) socket.send(JSON.stringify(message))
      },
    }
    let open = false
    const ready = () => {
      if (open) return
      open = true
      resolve(wire)
    }
    socket.addEventListener('open', () => setup(wire, ready))
    socket.addEventListener('error', () => {
      if (!open) reject(new Error(`The realtime session could not connect to ${url.split('?')[0]}`))
      else events.emit({ type: 'error', message: 'The realtime connection failed' })
    })
    socket.addEventListener('close', () => {
      if (!open) reject(new Error(`The realtime session could not connect to ${url.split('?')[0]}`))
      events.emit({ type: 'close' })
      events.clear()
    })
    socket.addEventListener('message', event => {
      messageText(event.data, text => {
        let message: unknown
        try {
          message = JSON.parse(text)
        } catch {
          return events.emit({
            type: 'error',
            message: 'The server sent a message that is not JSON',
          })
        }
        if (isRecord(message)) handle(message, wire, ready)
      })
    })
    onAbort(signal, () => socket.close())
  })
}

// ---- OpenAI Realtime ----

/** The options of OpenAI Realtime that WebSocket and WebRTC share. */
export interface OpenAISessionOptions {
  /** The default is `alloy`. */
  voice?: string
  instructions?: string
  /** The model that writes the transcript of the user. The default is `gpt-4o-mini-transcribe`. */
  transcriptionModel?: string
}

/** The `session.update` message. WebRTC sends no audio format: the media tracks carry it. */
export function openAISessionUpdate(
  options: OpenAISessionOptions,
  format?: { type: string; rate: number },
): Json {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      ...(options.instructions && { instructions: options.instructions }),
      audio: {
        input: {
          ...(format && { format }),
          turn_detection: { type: 'server_vad' },
          transcription: { model: options.transcriptionModel ?? 'gpt-4o-mini-transcribe' },
        },
        output: { ...(format && { format }), voice: options.voice ?? 'alloy' },
      },
    },
  }
}

/** The events of OpenAI Realtime that WebSocket and WebRTC map the same way. */
export function openAIEvent(message: Json): RealtimeEvent | null {
  switch (message['type']) {
    case 'input_audio_buffer.speech_stopped':
      return { type: 'speech-stopped' }
    case 'conversation.item.input_audio_transcription.delta':
      return { type: 'transcript', role: 'user', text: str(message['delta']), final: false }
    case 'conversation.item.input_audio_transcription.completed':
      return { type: 'transcript', role: 'user', text: str(message['transcript']), final: true }
    case 'response.output_audio_transcript.delta':
    case 'response.audio_transcript.delta':
      return { type: 'transcript', role: 'assistant', text: str(message['delta']), final: false }
    case 'response.output_audio_transcript.done':
    case 'response.audio_transcript.done':
      return {
        type: 'transcript',
        role: 'assistant',
        text: str(message['transcript']),
        final: true,
      }
    case 'error': {
      const error = message['error']
      // The server cancelled the answer itself before our `response.cancel` came.
      if (isRecord(error) && error['code'] === 'response_cancel_not_active') return null
      return {
        type: 'error',
        message: isRecord(error) ? str(error['message']) : 'The server sent an error',
      }
    }
    default:
      return null
  }
}

/** A user message and a request for a response. */
export const openAIText = (text: string): Json[] => [
  {
    type: 'conversation.item.create',
    item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  },
  { type: 'response.create' },
]

export interface OpenAIRealtimeOptions extends OpenAISessionOptions {
  /**
   * The key. In a browser, use an ephemeral client secret (`ek_…`) that your server makes; do
   * not put a real key in a page.
   */
  apiKey: string
  /** The default is `gpt-realtime`. */
  model?: string
  /** The full URL, for a proxy. */
  url?: string
  socket?: WebSocketFactory
}

const OPENAI_RATE = 24000

/** OpenAI Realtime over a WebSocket, with server voice detection and barge-in. */
export function openAIRealtime(options: OpenAIRealtimeOptions): RealtimeVoice {
  const model = options.model ?? 'gpt-realtime'
  const url = options.url ?? `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`
  return {
    async connect({ signal, playedMs } = {}) {
      /** The answer that the server makes now, between response.created and response.done. */
      let responseActive = false
      /** The item of the answer audio, and the milliseconds of audio that came for it. */
      let audioItem: string | null = null
      let receivedMs = 0
      /** The item that the user interrupted. The server can still send some of its audio. */
      let cutItem: string | null = null

      const interrupt = (wire: Wire) => {
        if (audioItem === null) return
        if (responseActive) wire.send({ type: 'response.cancel' })
        wire.send({
          type: 'conversation.item.truncate',
          item_id: audioItem,
          content_index: 0,
          audio_end_ms: Math.round(Math.min(playedMs?.() ?? receivedMs, receivedMs)),
        })
        cutItem = audioItem
        audioItem = null
        receivedMs = 0
        responseActive = false
        wire.events.emit({ type: 'interrupted' })
      }

      const wire = await openSocket(
        options.socket ?? browserSocket,
        url,
        ['realtime', `openai-insecure-api-key.${options.apiKey}`],
        signal,
        (wire, ready) => {
          ready()
          wire.send(openAISessionUpdate(options, { type: 'audio/pcm', rate: OPENAI_RATE }))
        },
        (message, wire) => {
          const emit = (event: RealtimeEvent) => wire.events.emit(event)
          switch (message['type']) {
            case 'input_audio_buffer.speech_started':
              emit({ type: 'speech-started' })
              return interrupt(wire)
            case 'response.created':
              responseActive = true
              return
            case 'response.output_audio.delta':
            case 'response.audio.delta': {
              const item = str(message['item_id'])
              if (item !== '' && item === cutItem) return
              const pcm = decodePcm16(str(message['delta']))
              if (item !== audioItem) {
                audioItem = item
                receivedMs = 0
              }
              receivedMs += (pcm.length / OPENAI_RATE) * 1000
              return emit({ type: 'audio', pcm, sampleRate: OPENAI_RATE })
            }
            case 'response.done':
              responseActive = false
              return emit({ type: 'response-done' })
            default: {
              const event = openAIEvent(message)
              if (event) emit(event)
            }
          }
        },
      )
      return {
        inputRate: OPENAI_RATE,
        on: listener => wire.events.add(listener),
        sendAudio: pcm => wire.send({ type: 'input_audio_buffer.append', audio: encodePcm16(pcm) }),
        sendText: text => openAIText(text).forEach(message => wire.send(message)),
        interrupt: () => interrupt(wire),
        close: () => wire.socket.close(),
      }
    },
  }
}

// ---- Gemini Live ----

export interface GeminiLiveOptions {
  /** The key. In a browser, use an ephemeral token and `url`; do not put a real key in a page. */
  apiKey?: string
  /** The default is `models/gemini-live-2.5-flash-preview`. */
  model?: string
  /** A prebuilt voice, such as `Puck` or `Kore`. */
  voice?: string
  instructions?: string
  /** The full URL, for an ephemeral token or a proxy. */
  url?: string
  socket?: WebSocketFactory
}

const GEMINI_INPUT_RATE = 16000
const GEMINI_OUTPUT_RATE = 24000
const GEMINI_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

function sampleRate(mimeType: string): number {
  const match = /rate=(\d+)/.exec(mimeType)
  return match ? Number(match[1]) : GEMINI_OUTPUT_RATE
}

/** Gemini Live over a WebSocket. The server detects barge-in and sends `interrupted`. */
export function geminiLive(options: GeminiLiveOptions): RealtimeVoice {
  const url = options.url ?? `${GEMINI_URL}?key=${encodeURIComponent(options.apiKey ?? '')}`
  const model = options.model ?? 'models/gemini-live-2.5-flash-preview'
  return {
    async connect({ signal } = {}) {
      /** The model sends the audio of a turn now. */
      let turnActive = false
      /** The user interrupted the turn from the client: the server still sends its audio. */
      let muted = false
      const endTurn = () => {
        turnActive = false
        muted = false
      }

      const wire = await openSocket(
        options.socket ?? browserSocket,
        url,
        undefined,
        signal,
        wire => {
          wire.send({
            setup: {
              model,
              generationConfig: {
                responseModalities: ['AUDIO'],
                ...(options.voice && {
                  speechConfig: {
                    voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } },
                  },
                }),
              },
              ...(options.instructions && {
                systemInstruction: { parts: [{ text: options.instructions }] },
              }),
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          })
        },
        (message, wire, ready) => {
          if ('setupComplete' in message) return ready()
          const emit = (event: RealtimeEvent) => wire.events.emit(event)
          const content = message['serverContent']
          if (!isRecord(content)) return
          const input = content['inputTranscription']
          if (isRecord(input))
            emit({ type: 'transcript', role: 'user', text: str(input['text']), final: false })
          const turn = content['modelTurn']
          const parts = isRecord(turn) && Array.isArray(turn['parts']) ? turn['parts'] : []
          for (const part of parts) {
            const data = isRecord(part) ? part['inlineData'] : null
            if (!isRecord(data) || !str(data['mimeType']).startsWith('audio/pcm')) continue
            turnActive = true
            if (muted) continue
            emit({
              type: 'audio',
              pcm: decodePcm16(str(data['data'])),
              sampleRate: sampleRate(str(data['mimeType'])),
            })
          }
          const output = content['outputTranscription']
          if (isRecord(output))
            emit({ type: 'transcript', role: 'assistant', text: str(output['text']), final: false })
          if (content['interrupted'] === true) {
            endTurn()
            emit({ type: 'speech-started' })
            emit({ type: 'interrupted' })
          }
          if (content['turnComplete'] === true) {
            endTurn()
            emit({ type: 'response-done' })
          }
        },
      )
      return {
        inputRate: GEMINI_INPUT_RATE,
        on: listener => wire.events.add(listener),
        sendAudio: pcm =>
          wire.send({
            realtimeInput: {
              audio: { data: encodePcm16(pcm), mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}` },
            },
          }),
        sendText: text =>
          wire.send({
            clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true },
          }),
        interrupt: () => {
          muted = turnActive
          wire.events.emit({ type: 'interrupted' })
        },
        close: () => wire.socket.close(),
      }
    },
  }
}

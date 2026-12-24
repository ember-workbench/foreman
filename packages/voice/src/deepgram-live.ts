// Deepgram live streaming speech to text over a WebSocket (ADR 0160). The microphone sends
// PCM16 chunks as binary messages, and Deepgram answers with interim and final results. A
// KeepAlive message keeps the socket open while the user does not speak, and CloseStream asks
// Deepgram for the last results before it closes the socket.
import { onAbort } from './abort'
import { Listeners } from './listeners'
import { browserSocket, messageText } from './realtime'
import type { WebSocketFactory } from './realtime'
import type { PcmCapture, PcmMicrophone } from './session'
import type { SpeechToText, Transcript } from './types'

export interface DeepgramLiveOptions {
  /**
   * The key, sent as the `token` subprotocol. In a browser, use a short-lived token that your
   * server makes; do not put a real key in a page.
   */
  apiKey: string
  /** The microphone that gives PCM16 chunks (`browserPcmMicrophone` in a browser). */
  microphone: PcmMicrophone
  /** The default is `nova-3`. */
  model?: string
  language?: string
  /** The sample rate of the microphone. The default is 16000. */
  sampleRate?: number
  /** The URL of the listen endpoint, for a proxy. The default is the Deepgram endpoint. */
  url?: string
  socket?: WebSocketFactory
  /** The time between two KeepAlive messages, in milliseconds. The default is 5000. */
  keepAliveMs?: number
  /** The time that `stop` waits for the last results, in milliseconds. The default is 3000. */
  closeTimeoutMs?: number
}

interface Result {
  transcript: string
  final: boolean
}

function parseResult(text: string): Result | null {
  let message: unknown
  try {
    message = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof message !== 'object' || message === null) return null
  const { type, is_final, channel } = message as {
    type?: unknown
    is_final?: unknown
    channel?: { alternatives?: { transcript?: unknown }[] }
  }
  if (type !== 'Results') return null
  const transcript = channel?.alternatives?.[0]?.transcript
  return { transcript: typeof transcript === 'string' ? transcript : '', final: is_final === true }
}

/** Deepgram `/v1/listen` over a WebSocket: live speech to text with interim results. */
export function deepgramLive(options: DeepgramLiveOptions): SpeechToText {
  const {
    apiKey,
    microphone,
    model = 'nova-3',
    sampleRate = 16000,
    keepAliveMs = 5000,
    closeTimeoutMs = 3000,
  } = options
  const factory = options.socket ?? browserSocket
  return {
    async listen({ language = options.language, signal } = {}) {
      const query = new URLSearchParams({
        model,
        encoding: 'linear16',
        sample_rate: String(sampleRate),
        channels: '1',
        interim_results: 'true',
        smart_format: 'true',
        ...(language && { language }),
      })
      const base = options.url ?? 'wss://api.deepgram.com/v1/listen'
      const socket = factory(`${base}?${query}`, ['token', apiKey])
      const listeners = new Listeners<Transcript>()
      const finals: string[] = []
      const joined = (...parts: string[]) =>
        [...finals, ...parts].filter(part => part !== '').join(' ')
      let closed = false
      const onClose = new Listeners<void>()

      await new Promise<void>((resolve, reject) => {
        const failed = () => reject(new Error('Deepgram live could not connect'))
        socket.addEventListener('open', () => resolve())
        socket.addEventListener('error', failed)
        socket.addEventListener('close', () => {
          closed = true
          failed()
          onClose.emit()
        })
        onAbort(signal, () => socket.close())
      })

      socket.addEventListener('message', event =>
        messageText(event.data, text => {
          const result = parseResult(text)
          if (!result) return
          if (result.final) {
            finals.push(result.transcript)
            listeners.emit({ text: joined(), final: true })
          } else listeners.emit({ text: joined(result.transcript), final: false })
        }),
      )
      const keepAlive = setInterval(() => {
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'KeepAlive' }))
      }, keepAliveMs)
      let capture: PcmCapture
      try {
        capture = await microphone.start(sampleRate, pcm => {
          // A copy: the worklet can use its buffer again.
          if (socket.readyState === 1) socket.send(new Int16Array(pcm))
        })
      } catch (error) {
        clearInterval(keepAlive)
        socket.close()
        throw error
      }
      let ended = false
      const end = () => {
        if (ended) return
        ended = true
        clearInterval(keepAlive)
        capture.stop()
      }
      // The server can close the socket while the user speaks (for example after a timeout).
      onClose.add(end)
      if (closed) end()
      const cancel = () => {
        end()
        listeners.clear()
        socket.close()
      }
      onAbort(signal, cancel)

      return {
        amplitude: capture.amplitude,
        onTranscript: listener => listeners.add(listener),
        cancel,
        async stop() {
          end()
          if (!closed) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(() => {
                socket.close()
                resolve()
              }, closeTimeoutMs)
              onClose.add(() => {
                clearTimeout(timer)
                resolve()
              })
              if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'CloseStream' }))
            })
          }
          listeners.clear()
          return joined()
        },
      }
    },
  }
}

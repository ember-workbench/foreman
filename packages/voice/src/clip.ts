// Adapters that join a microphone or an output with a clip adapter: a Transcriber (cloud or
// local server) becomes a SpeechToText, and a Synthesizer becomes a TextToSpeech. The in-browser
// WASM option is a Transcriber with a loader hook.
import { onAbort } from './abort'
import { switchAmplitude } from './amplitude'
import { Listeners } from './listeners'
import type {
  AudioPlayer,
  Microphone,
  SpeechToText,
  Synthesizer,
  TextToSpeech,
  Transcriber,
  Transcript,
} from './types'

/** The open microphone: a pause after speech ends the clip, and a new clip starts at once. */
export interface EndOnSilence {
  /** The time that the level must stay under `level` to end the clip, in milliseconds. */
  ms: number
  /** The level of silence, from 0 to 1. A level at or above it is speech. */
  level: number
}

/** The interval at which the open microphone reads the level, in milliseconds. */
const CHECK_MS = 50

/**
 * Speech to text that records a clip, then sends it to a transcriber on stop. With
 * `endOnSilence`, each pause after speech also sends the clip and starts a new one: the
 * session gives each text as a final transcript with `utterance: true`, and stays open.
 */
export function clipSpeechToText({
  microphone,
  transcriber,
  endOnSilence,
}: {
  microphone: Microphone
  transcriber: Transcriber
  endOnSilence?: EndOnSilence
}): SpeechToText {
  return {
    async listen(options = {}) {
      const record = () =>
        microphone.record(options.signal ? { signal: options.signal } : undefined)
      let recording = await record()
      const listeners = new Listeners<Transcript>()
      let heard = !endOnSilence
      let quietSince: number | null = null
      // The swap to the next clip, and the texts of the pauses in order. A stop waits for both.
      let swapping: Promise<void> = Promise.resolve()
      let ending: Promise<void> = Promise.resolve()
      let busy = false
      let failure: unknown = null
      let closed = false
      const fail = (error: unknown) => void (failure ??= error)
      const send = (clip: Promise<Blob>) => async () => {
        const text = await transcriber.transcribe(await clip, options)
        if (text) listeners.emit({ text, final: true, utterance: true })
      }
      // Only the swap blocks the watch, so the user can speak while the transcriber works.
      const pause = async () => {
        const ended = recording
        const next = await record()
        if (closed) return (next.cancel(), ended.cancel())
        recording = next
        ending = ending.then(send(ended.stop())).catch(fail)
      }
      const check = () => {
        if (busy || !endOnSilence) return
        if (recording.amplitude.level() >= endOnSilence.level) {
          heard = true
          quietSince = null
          return
        }
        if (!heard) return
        quietSince ??= Date.now()
        if (Date.now() - quietSince < endOnSilence.ms) return
        heard = false
        quietSince = null
        busy = true
        // shortcut: a failed pause shows on the stop, not at once; add an error event if needed.
        swapping = pause()
          .catch(fail)
          .finally(() => (busy = false))
      }
      const timer = endOnSilence ? setInterval(check, CHECK_MS) : null
      const unwatch = () => {
        if (timer !== null) clearInterval(timer)
      }
      onAbort(options.signal, unwatch)
      return {
        amplitude: switchAmplitude(() => recording.amplitude),
        onTranscript: listener => listeners.add(listener),
        async stop() {
          unwatch()
          await swapping
          await ending
          if (failure !== null) {
            recording.cancel()
            throw failure
          }
          const clip = await recording.stop()
          if (!heard) return ''
          const text = await transcriber.transcribe(clip, options)
          listeners.emit({ text, final: true })
          return text
        },
        cancel: () => {
          closed = true
          unwatch()
          listeners.clear()
          recording.cancel()
        },
      }
    },
  }
}

/** Text to speech that makes a clip with a synthesizer and plays it. */
export function clipTextToSpeech({
  synthesizer,
  player,
}: {
  synthesizer: Synthesizer
  player: AudioPlayer
}): TextToSpeech {
  return {
    async speak(text, options = {}) {
      const clip = await synthesizer.synthesize(text, options)
      return player.play(clip, options.signal ? { signal: options.signal } : undefined)
    },
  }
}

/** A speech model that runs in the browser (for example whisper.cpp built to WASM). */
export interface WasmSpeechModel {
  /** Mono samples at 16 kHz, from -1 to 1. */
  transcribe(samples: Float32Array, options?: { language?: string }): Promise<string>
}

export interface WasmTranscriberOptions {
  /**
   * The loader hook: loads the WASM module and the model weights, and gives the model. It
   * runs once, on the first clip. Foreman ships no WASM build; the host gives one.
   */
  load: () => Promise<WasmSpeechModel>
  /** Decodes a clip to mono samples at 16 kHz. The default uses an OfflineAudioContext. */
  decode?: (clip: Blob) => Promise<Float32Array>
}

async function decodeTo16k(clip: Blob): Promise<Float32Array> {
  const context = new OfflineAudioContext(1, 1, 16000)
  const decoded = await context.decodeAudioData(await clip.arrayBuffer())
  const render = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000)
  const source = render.createBufferSource()
  source.buffer = decoded
  source.connect(render.destination)
  source.start()
  return (await render.startRendering()).getChannelData(0)
}

/** A Transcriber on a speech model in the browser, through a loader hook. */
export function wasmTranscriber({
  load,
  decode = decodeTo16k,
}: WasmTranscriberOptions): Transcriber {
  let model: Promise<WasmSpeechModel> | null = null
  return {
    async transcribe(audio, { language } = {}) {
      model ??= Promise.resolve(load()).catch((error: unknown) => {
        // The next clip loads the model again.
        model = null
        throw error
      })
      const [speech, samples] = await Promise.all([model, decode(audio)])
      return (await speech.transcribe(samples, language ? { language } : {})).trim()
    },
  }
}

// The Web Speech adapters: SpeechRecognition (speech to text) and speechSynthesis (text to
// speech) of the browser. Web Audio cannot read their audio, so the amplitude is a pulse on
// each result and on each word, unless the host gives a source.
import { onAbort } from './abort'
import { PulseAmplitude } from './amplitude'
import type { AmplitudeSource } from './amplitude'
import { Listeners } from './listeners'
import type { Playback, SpeechSession, SpeechToText, TextToSpeech, Transcript } from './types'

/** One result of SpeechRecognition: its alternatives, and `isFinal`. */
export interface RecognitionResultLike extends ArrayLike<{ transcript: string }> {
  readonly isFinal: boolean
}

export interface RecognitionResultEvent {
  readonly resultIndex: number
  readonly results: ArrayLike<RecognitionResultLike>
}

/** The members of SpeechRecognition that the adapter uses. */
export interface RecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: RecognitionResultEvent) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

interface SpeechWindow {
  SpeechRecognition?: new () => RecognitionLike
  webkitSpeechRecognition?: new () => RecognitionLike
}

function browserRecognition(): RecognitionLike | null {
  if (typeof window === 'undefined') return null
  const speechWindow = window as unknown as SpeechWindow
  const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition
  return Recognition ? new Recognition() : null
}

export interface WebSpeechRecognitionOptions {
  /** Makes a SpeechRecognition, or gives null. The default is the one of the browser. */
  recognition?: () => RecognitionLike | null
  /** The level of the microphone, when the host has one (for example `mediaStreamAmplitude`). */
  amplitude?: AmplitudeSource
}

/** Speech to text with the SpeechRecognition of the browser. */
export function webSpeechRecognition(options: WebSpeechRecognitionOptions = {}): SpeechToText {
  const make = options.recognition ?? browserRecognition
  return {
    async listen({ language, signal } = {}): Promise<SpeechSession> {
      const recognition = make()
      if (!recognition) throw new Error('This browser has no speech recognition')
      const pulse = new PulseAmplitude()
      const listeners = new Listeners<Transcript>()
      let finalText = ''
      let error: string | null = null
      let ended = false
      const end = new Listeners<void>()
      recognition.lang = language ?? (typeof navigator === 'undefined' ? 'en' : navigator.language)
      recognition.continuous = true
      recognition.interimResults = true
      recognition.onresult = event => {
        const results = Array.from(event.results)
        const text = (result: RecognitionResultLike) => result[0]?.transcript ?? ''
        finalText = results
          .filter(result => result.isFinal)
          .map(text)
          .join(' ')
          .trim()
        const last = results.at(-1)
        pulse.pulse(0.7)
        listeners.emit({
          text: results.map(text).join(' ').trim(),
          final: last?.isFinal ?? false,
        })
      }
      recognition.onerror = event => {
        // The browser gives `no-speech` after a time of silence. The text before it is good.
        if (event.error !== 'no-speech') error = event.error
      }
      recognition.onend = () => {
        ended = true
        end.emit()
      }
      recognition.start()
      onAbort(signal, () => recognition.abort())
      return {
        amplitude: options.amplitude ?? pulse,
        onTranscript: listener => listeners.add(listener),
        stop: () =>
          new Promise<string>((resolve, reject) => {
            const settle = () => (error === null ? resolve(finalText) : reject(new Error(error)))
            if (ended) return settle()
            end.add(settle)
            recognition.stop()
          }),
        cancel: () => {
          listeners.clear()
          recognition.abort()
        },
      }
    },
  }
}

/** The members of SpeechSynthesisUtterance that the adapter uses. */
export interface UtteranceLike {
  readonly text: string
  voice: { name: string; voiceURI: string } | null
  addEventListener(type: 'end' | 'error' | 'boundary', listener: () => void): void
}

/** The members of speechSynthesis that the adapter uses. */
export interface SynthesisLike {
  speak(utterance: UtteranceLike): void
  cancel(): void
  getVoices(): { name: string; voiceURI: string }[]
}

export interface WebSpeechSynthesisOptions {
  /** The default is `window.speechSynthesis`. */
  synthesis?: SynthesisLike
  /** Makes an utterance. The default is `new SpeechSynthesisUtterance(text)`. */
  utterance?: (text: string) => UtteranceLike
}

/** Text to speech with the speechSynthesis of the browser. */
export function webSpeechSynthesis(options: WebSpeechSynthesisOptions = {}): TextToSpeech {
  return {
    async speak(text, { voice, signal } = {}): Promise<Playback> {
      const synthesis: SynthesisLike | undefined = options.synthesis ?? globalThis.speechSynthesis
      if (!synthesis) throw new Error('This browser has no speech synthesis')
      const utterance: UtteranceLike =
        options.utterance?.(text) ?? new SpeechSynthesisUtterance(text)
      if (voice) {
        const match = synthesis
          .getVoices()
          .find(candidate => candidate.name === voice || candidate.voiceURI === voice)
        if (match) utterance.voice = match
      }
      const pulse = new PulseAmplitude({ decayMs: 300 })
      const done = new Promise<void>(resolve => {
        utterance.addEventListener('end', () => resolve())
        utterance.addEventListener('error', () => resolve())
      })
      utterance.addEventListener('boundary', () => pulse.pulse(0.8))
      synthesis.speak(utterance)
      onAbort(signal, () => synthesis.cancel())
      pulse.pulse(0.6)
      return { done, amplitude: pulse, stop: () => synthesis.cancel() }
    },
  }
}

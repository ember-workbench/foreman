import { describe, expect, it } from 'vitest'
import { RECORDED_PHRASE, RECORDED_WEB_SPEECH } from '@foreman-ts/test-support'
import { webSpeechSynthesis, webSpeechRecognition } from '../src/index.ts'
import type {
  RecognitionLike,
  RecognitionResultEvent,
  SynthesisLike,
  UtteranceLike,
} from '../src/index.ts'

/** A SpeechRecognition that gives the recorded results when it starts. */
class FakeRecognition implements RecognitionLike {
  lang = ''
  continuous = false
  interimResults = false
  started = false
  aborted = false
  onresult: ((event: RecognitionResultEvent) => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  onend: (() => void) | null = null

  start() {
    this.started = true
    // Each event has all the results so far; the last one changes.
    RECORDED_WEB_SPEECH.forEach(({ transcript, isFinal }) => {
      const result = Object.assign([{ transcript }], { isFinal })
      this.onresult?.({ resultIndex: 0, results: [result] })
    })
  }
  stop() {
    queueMicrotask(() => this.onend?.())
  }
  abort() {
    this.aborted = true
    this.onend?.()
  }
}

describe('webSpeechRecognition', () => {
  it('gives partial and final results, then the final text on stop', async () => {
    const recognition = new FakeRecognition()
    const stt = webSpeechRecognition({ recognition: () => recognition })
    const session = await stt.listen({ language: 'en-GB' })
    expect(recognition.lang).toBe('en-GB')
    expect(recognition.interimResults).toBe(true)
    expect(recognition.continuous).toBe(true)
    expect(await session.stop()).toBe(RECORDED_PHRASE)
  })

  it('tells the listeners of each result', async () => {
    const recognition = new FakeRecognition()
    recognition.start = () => {
      recognition.started = true
    }
    const session = await webSpeechRecognition({ recognition: () => recognition }).listen()
    const seen: string[] = []
    session.onTranscript(t => seen.push(`${t.final}:${t.text}`))
    const result = Object.assign([{ transcript: 'Hi' }], { isFinal: false })
    recognition.onresult?.({ resultIndex: 0, results: [result] })
    expect(seen).toEqual(['false:Hi'])
    expect(session.amplitude.level()).toBeGreaterThan(0)
  })

  it('fails the stop on a recognition error', async () => {
    const recognition = new FakeRecognition()
    recognition.start = () => {}
    recognition.stop = () => {
      recognition.onerror?.({ error: 'not-allowed' })
      recognition.onend?.()
    }
    const session = await webSpeechRecognition({ recognition: () => recognition }).listen()
    await expect(session.stop()).rejects.toThrow('not-allowed')
  })

  it('gives the text when the browser heard no more speech', async () => {
    const recognition = new FakeRecognition()
    const session = await webSpeechRecognition({ recognition: () => recognition }).listen()
    recognition.onerror?.({ error: 'no-speech' })
    recognition.onend?.()
    expect(await session.stop()).toBe(RECORDED_PHRASE)
  })

  it('aborts when the signal aborted before it listens', async () => {
    const recognition = new FakeRecognition()
    await webSpeechRecognition({ recognition: () => recognition }).listen({
      signal: AbortSignal.abort(),
    })
    expect(recognition.started).toBe(true)
    expect(recognition.aborted).toBe(true)
  })

  it('aborts on cancel', async () => {
    const recognition = new FakeRecognition()
    const session = await webSpeechRecognition({ recognition: () => recognition }).listen()
    session.cancel()
    expect(recognition.aborted).toBe(true)
  })

  it('fails when the browser has no speech recognition', async () => {
    await expect(webSpeechRecognition({ recognition: () => null }).listen()).rejects.toThrow(
      /no speech recognition/,
    )
  })
})

describe('webSpeechSynthesis', () => {
  /** An utterance that the test can fire events on. */
  class FakeUtterance implements UtteranceLike {
    voice: { name: string; voiceURI: string } | null = null
    #listeners: { type: string; listener: () => void }[] = []
    constructor(readonly text: string) {}
    addEventListener(type: 'end' | 'error' | 'boundary', listener: () => void) {
      this.#listeners.push({ type, listener })
    }
    fire(type: 'end' | 'error' | 'boundary') {
      this.#listeners.filter(l => l.type === type).forEach(l => l.listener())
    }
  }

  function fakeSynthesis() {
    const spoken: FakeUtterance[] = []
    let cancelled = 0
    const synthesis: SynthesisLike = {
      speak: utterance => {
        if (utterance instanceof FakeUtterance) spoken.push(utterance)
      },
      cancel: () => {
        cancelled += 1
        spoken.at(-1)?.fire('end')
      },
      getVoices: () => [{ name: 'Daniel', voiceURI: 'daniel' }],
    }
    const utterance = (text: string) => new FakeUtterance(text)
    return { synthesis, utterance, spoken, cancelled: () => cancelled }
  }

  it('speaks with the named voice, pulses on each word, and ends', async () => {
    const fake = fakeSynthesis()
    const tts = webSpeechSynthesis({ synthesis: fake.synthesis, utterance: fake.utterance })
    const playback = await tts.speak('Hello there', { voice: 'Daniel' })
    const utterance = fake.spoken[0]
    expect(utterance?.text).toBe('Hello there')
    expect(utterance?.voice?.name).toBe('Daniel')
    utterance?.fire('boundary')
    expect(playback.amplitude.level()).toBeGreaterThan(0)
    utterance?.fire('end')
    await playback.done
  })

  it('cancels the speech on stop', async () => {
    const fake = fakeSynthesis()
    const tts = webSpeechSynthesis({ synthesis: fake.synthesis, utterance: fake.utterance })
    const playback = await tts.speak('Hello')
    playback.stop()
    await playback.done
    expect(fake.cancelled()).toBe(1)
  })

  it('cancels the speech when the signal aborted before it speaks', async () => {
    const fake = fakeSynthesis()
    const tts = webSpeechSynthesis({ synthesis: fake.synthesis, utterance: fake.utterance })
    const playback = await tts.speak('Hello', { signal: AbortSignal.abort() })
    await playback.done
    expect(fake.cancelled()).toBe(1)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeAmplitudeSource } from '@foreman-ts/test-support'
import { VoiceSession, clipSpeechToText, clipTextToSpeech, wasmTranscriber } from '../src/index.ts'
import type { AudioPlayer, Microphone, Synthesizer, Transcriber } from '../src/index.ts'

const clip = new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' })

function fakeMicrophone() {
  const calls: string[] = []
  const amplitude = new FakeAmplitudeSource(0.5)
  const microphone: Microphone = {
    async record() {
      calls.push('record')
      return {
        amplitude,
        stop: async () => (calls.push('stop'), clip),
        cancel: () => calls.push('cancel'),
      }
    },
  }
  return { microphone, calls, amplitude }
}

describe('clipSpeechToText', () => {
  it('records a clip, sends it to the transcriber, and gives a final transcript', async () => {
    const { microphone, calls, amplitude } = fakeMicrophone()
    const got: Blob[] = []
    const transcriber: Transcriber = {
      transcribe: async (audio, options) => (got.push(audio), `text in ${options?.language}`),
    }
    const stt = clipSpeechToText({ microphone, transcriber })
    const session = await stt.listen({ language: 'fr' })
    expect(session.amplitude.level()).toBe(amplitude.level())
    const seen: string[] = []
    session.onTranscript(t => seen.push(`${t.final}:${t.text}`))
    expect(await session.stop()).toBe('text in fr')
    expect(got).toEqual([clip])
    expect(seen).toEqual(['true:text in fr'])
    expect(calls).toEqual(['record', 'stop'])
  })

  it('cancels the recording', async () => {
    const { microphone, calls } = fakeMicrophone()
    const transcriber: Transcriber = { transcribe: async () => 'x' }
    const session = await clipSpeechToText({ microphone, transcriber }).listen()
    session.cancel()
    expect(calls).toEqual(['record', 'cancel'])
  })
})

/** A microphone that gives clip 1, clip 2, ... One amplitude source is the level of the room. */
function clipMicrophone() {
  const room = new FakeAmplitudeSource(0)
  const calls: string[] = []
  let count = 0
  const microphone: Microphone = {
    async record() {
      const n = ++count
      calls.push(`record ${n}`)
      return {
        amplitude: room,
        stop: async () => (calls.push(`stop ${n}`), new Blob([`clip ${n}`])),
        cancel: () => calls.push(`cancel ${n}`),
      }
    },
  }
  const transcriber: Transcriber = { transcribe: async audio => `text of ${await audio.text()}` }
  return { microphone, transcriber, room, calls }
}

describe('clipSpeechToText with endOnSilence', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const open = (heard: string[]) => {
    const mic = clipMicrophone()
    const voice = new VoiceSession({
      stt: clipSpeechToText({ ...mic, endOnSilence: { ms: 1000, level: 0.1 } }),
      onTranscript: text => void heard.push(text),
    })
    return { ...mic, voice }
  }

  it('sends each clip that a pause ends, and the machine stays listening', async () => {
    const heard: string[] = []
    const { voice, room, calls } = open(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(800)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    expect(heard).toEqual(['text of clip 1'])
    expect(voice.state).toBe('listening')
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(800)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    expect(heard).toEqual(['text of clip 1', 'text of clip 2'])
    expect(voice.state).toBe('listening')
    expect(calls).toEqual(['record 1', 'record 2', 'stop 1', 'record 3', 'stop 2'])
  })

  it('sends nothing for silence with no speech before it', async () => {
    const heard: string[] = []
    const { voice, calls } = open(heard)
    await voice.listen()
    await vi.advanceTimersByTimeAsync(5000)
    expect(heard).toEqual([])
    expect(voice.state).toBe('listening')
    expect(await voice.stopListening()).toBe('')
    expect(heard).toEqual([])
    expect(voice.state).toBe('idle')
    expect(calls).toEqual(['record 1', 'stop 1'])
  })

  it('a stop in the middle of the speech sends the clip in progress', async () => {
    const heard: string[] = []
    const { voice, room } = open(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(600)
    expect(await voice.stopListening()).toBe('text of clip 1')
    expect(heard).toEqual(['text of clip 1'])
    expect(voice.state).toBe('idle')
  })

  it('a short pause does not end the clip', async () => {
    const heard: string[] = []
    const { voice, room } = open(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(500)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(600)
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(500)
    expect(heard).toEqual([])
    expect(await voice.stopListening()).toBe('text of clip 1')
  })

  /** A transcriber that waits until the test resolves each clip, or rejects it. */
  const slowTranscriber = () => {
    const waiting = new Map<string, { resolve: () => void; reject: (e: Error) => void }>()
    const transcriber: Transcriber = {
      transcribe: async audio => {
        const name = await audio.text()
        await new Promise<void>((resolve, reject) => waiting.set(name, { resolve, reject }))
        return `text of ${name}`
      },
    }
    return { transcriber, waiting }
  }

  const openSlow = (heard: string[]) => {
    const mic = clipMicrophone()
    const slow = slowTranscriber()
    const voice = new VoiceSession({
      stt: clipSpeechToText({
        microphone: mic.microphone,
        transcriber: slow.transcriber,
        endOnSilence: { ms: 1000, level: 0.1 },
      }),
      onTranscript: text => void heard.push(text),
    })
    return { ...mic, ...slow, voice }
  }

  it('hears speech while the clip before it is with the transcriber', async () => {
    const heard: string[] = []
    const { voice, room, calls, waiting } = openSlow(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(800)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(300)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    expect(calls).toContain('record 3')
    waiting.get('clip 1')?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    waiting.get('clip 2')?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(heard).toEqual(['text of clip 1', 'text of clip 2'])
    expect(voice.state).toBe('listening')
  })

  it('a stop while a pause waits for its text still sends that text', async () => {
    const heard: string[] = []
    const { voice, room, waiting } = openSlow(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(800)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    const stopped = voice.stopListening()
    await vi.advanceTimersByTimeAsync(0)
    waiting.get('clip 1')?.resolve()
    expect(await stopped).toBe('')
    expect(heard).toEqual(['text of clip 1'])
    expect(voice.state).toBe('idle')
  })

  it('a failed pause closes the microphone on the stop', async () => {
    const heard: string[] = []
    const { voice, room, calls, waiting } = openSlow(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(800)
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(1200)
    waiting.get('clip 1')?.reject(new Error('The transcriber failed'))
    await vi.advanceTimersByTimeAsync(0)
    await voice.stopListening()
    expect(voice.state).toBe('error')
    expect(voice.error).toBe('The transcriber failed')
    expect(calls).toContain('cancel 2')
  })

  it('cancel stops the watch and sends nothing', async () => {
    const heard: string[] = []
    const { voice, room, calls } = open(heard)
    await voice.listen()
    room.set(0.5)
    await vi.advanceTimersByTimeAsync(500)
    voice.cancel()
    room.set(0.01)
    await vi.advanceTimersByTimeAsync(3000)
    expect(heard).toEqual([])
    expect(calls).toEqual(['record 1', 'cancel 1'])
  })
})

describe('clipSpeechToText with a signal', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('stops the watch of the pauses when the signal aborts', async () => {
    const { microphone, transcriber } = clipMicrophone()
    const abort = new AbortController()
    const stt = clipSpeechToText({
      microphone,
      transcriber,
      endOnSilence: { ms: 1000, level: 0.1 },
    })
    await stt.listen({ signal: abort.signal })
    expect(vi.getTimerCount()).toBe(1)
    abort.abort()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('clipTextToSpeech', () => {
  it('makes a clip and plays it', async () => {
    const played: Blob[] = []
    const audio = new Blob(['x'], { type: 'audio/mpeg' })
    const synthesizer: Synthesizer = {
      synthesize: async (_text, options) => {
        expect(options?.voice).toBe('nova')
        return audio
      },
    }
    const amplitude = new FakeAmplitudeSource(0.3)
    const player: AudioPlayer = {
      play: async blob => (
        played.push(blob),
        { done: Promise.resolve(), stop: () => {}, amplitude }
      ),
    }
    const playback = await clipTextToSpeech({ synthesizer, player }).speak('Hi', { voice: 'nova' })
    await playback.done
    expect(played).toEqual([audio])
    expect(playback.amplitude).toBe(amplitude)
  })
})

describe('wasmTranscriber', () => {
  it('loads the model once, through the loader hook, and transcribes the samples', async () => {
    let loads = 0
    const transcriber = wasmTranscriber({
      load: async () => {
        loads += 1
        return { transcribe: async (samples: Float32Array) => `${samples.length} samples` }
      },
      decode: async () => new Float32Array(16000),
    })
    expect(await transcriber.transcribe(clip)).toBe('16000 samples')
    expect(await transcriber.transcribe(clip)).toBe('16000 samples')
    expect(loads).toBe(1)
  })

  it('loads the model again after a load that failed', async () => {
    let loads = 0
    const transcriber = wasmTranscriber({
      load: async () => {
        loads += 1
        if (loads === 1) throw new Error('The network is down')
        return { transcribe: async () => 'hello' }
      },
      decode: async () => new Float32Array(1),
    })
    await expect(transcriber.transcribe(clip)).rejects.toThrow('The network is down')
    expect(await transcriber.transcribe(clip)).toBe('hello')
    expect(loads).toBe(2)
  })
})

import { describe, expect, it } from 'vitest'
import {
  browserMicrophone,
  browserPcmMicrophone,
  browserPcmPlayer,
  browserPlayer,
  floatToPcm16,
} from '../src/index.ts'
import type { AudioContextLike } from '../src/index.ts'

/** A Web Audio context with fake nodes. `now` is the clock of the context. */
function fakeContext() {
  const log: string[] = []
  const sources: { end: () => void }[] = []
  const analyser = {
    fftSize: 2,
    frequencyBinCount: 1,
    smoothingTimeConstant: 0,
    getByteTimeDomainData: (out: Uint8Array) => out.fill(255),
    getByteFrequencyData: (out: Uint8Array) => out.fill(255),
    connect: () => log.push('analyser->out'),
    disconnect: () => {},
  }
  const context = {
    currentTime: 0,
    state: 'running',
    destination: {},
    resume: async () => {},
    close: async () => void log.push('close'),
    createAnalyser: () => analyser,
    createMediaStreamSource: () => ({
      connect: () => log.push('mic->analyser'),
      disconnect: () => log.push('mic disconnect'),
    }),
    createBuffer: (_channels: number, length: number, rate: number) => ({
      duration: length / rate,
      getChannelData: () => new Float32Array(length),
    }),
    decodeAudioData: async () => ({ duration: 2, getChannelData: () => new Float32Array(1) }),
    createBufferSource() {
      const ended: (() => void)[] = []
      const end = () => ended.splice(0).forEach(listener => listener())
      sources.push({ end })
      return {
        buffer: null as object | null,
        addEventListener: (_type: 'ended', listener: () => void) => void ended.push(listener),
        connect: () => {},
        start: (at?: number) => void log.push(`start ${at ?? 0}`),
        stop: () => {
          log.push('stop')
          end()
        },
      }
    },
  } satisfies AudioContextLike
  return { context, log, sources }
}

/** A MediaRecorder that gives one chunk on stop. */
class FakeRecorder {
  mimeType = 'audio/webm'
  state = 'inactive'
  #listeners: { type: string; listener: (event: { data?: Blob }) => void }[] = []
  addEventListener(type: 'dataavailable' | 'stop', listener: (event: { data?: Blob }) => void) {
    this.#listeners.push({ type, listener })
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    const emit = (type: string, event: { data?: Blob }) =>
      this.#listeners.filter(l => l.type === type).forEach(l => l.listener(event))
    emit('dataavailable', { data: new Blob(['a'], { type: 'audio/webm' }) })
    emit('stop', {})
  }
}

const fakeStream = () => {
  const stopped: string[] = []
  return {
    stream: { getTracks: () => [{ stop: () => stopped.push('track') }] } as unknown as MediaStream,
    stopped,
  }
}

describe('browserMicrophone', () => {
  it('records a clip, reads its level, and closes the tracks', async () => {
    const { context, log } = fakeContext()
    const { stream, stopped } = fakeStream()
    const microphone = browserMicrophone({
      getUserMedia: async () => stream,
      context: () => context,
      recorder: () => new FakeRecorder(),
    })
    const recording = await microphone.record()
    expect(recording.amplitude.level()).toBeGreaterThan(0.9)
    const clip = await recording.stop()
    expect(clip.type).toBe('audio/webm')
    expect(clip.size).toBe(1)
    expect(stopped).toEqual(['track'])
    expect(log).toContain('mic disconnect')
  })

  it('stops the track when the browser cannot record', async () => {
    const { context, log } = fakeContext()
    const { stream, stopped } = fakeStream()
    const microphone = browserMicrophone({
      getUserMedia: async () => stream,
      context: () => context,
      recorder: () => {
        throw new Error('No recorder')
      },
    })
    await expect(microphone.record()).rejects.toThrow('No recorder')
    expect(stopped).toEqual(['track'])
    expect(log).toContain('close')
  })

  it('stops the track when the recorder does not start', async () => {
    const { context, log } = fakeContext()
    const { stream, stopped } = fakeStream()
    const recorder = new FakeRecorder()
    recorder.start = () => {
      throw new Error('No codec')
    }
    const microphone = browserMicrophone({
      getUserMedia: async () => stream,
      context: () => context,
      recorder: () => recorder,
    })
    await expect(microphone.record()).rejects.toThrow('No codec')
    expect(stopped).toEqual(['track'])
    expect(log).toContain('close')
  })

  it('stops the track when the browser gives no audio context', async () => {
    const { stream, stopped } = fakeStream()
    const microphone = browserMicrophone({
      getUserMedia: async () => stream,
      context: () => {
        throw new Error('No context')
      },
      recorder: () => new FakeRecorder(),
    })
    await expect(microphone.record()).rejects.toThrow('No context')
    expect(stopped).toEqual(['track'])
  })

  it('closes the context one time when the signal aborts after the stop', async () => {
    const { context, log } = fakeContext()
    const { stream } = fakeStream()
    const abort = new AbortController()
    const microphone = browserMicrophone({
      getUserMedia: async () => stream,
      context: () => context,
      recorder: () => new FakeRecorder(),
    })
    const recording = await microphone.record({ signal: abort.signal })
    await recording.stop()
    abort.abort()
    recording.cancel()
    expect(log.filter(line => line === 'close')).toHaveLength(1)
  })
})

describe('browserPlayer', () => {
  it('plays a clip through an analyser, and ends on stop', async () => {
    const { context, log } = fakeContext()
    const player = browserPlayer({ context: () => context })
    const playback = await player.play(new Blob(['x']))
    expect(log).toContain('start 0')
    expect(playback.amplitude.level()).toBeGreaterThan(0.9)
    playback.stop()
    await playback.done
  })

  it('stops a clip when the signal aborted while the clip decoded', async () => {
    const { context, log } = fakeContext()
    const abort = new AbortController()
    const playing = browserPlayer({ context: () => context }).play(new Blob(['x']), {
      signal: abort.signal,
    })
    abort.abort()
    await (
      await playing
    ).done
    expect(log.filter(line => line === 'stop')).toHaveLength(1)
  })
})

describe('browserPcmPlayer', () => {
  it('plays the chunks one after the other, counts the played time, and tells when it is idle', () => {
    const { context, log, sources } = fakeContext()
    const player = browserPcmPlayer({ context: () => context })
    let idle = 0
    player.onIdle(() => (idle += 1))
    player.enqueue(new Int16Array(2400), 24000)
    player.enqueue(new Int16Array(2400), 24000)
    expect(log.filter(line => line.startsWith('start'))).toEqual(['start 0', 'start 0.1'])
    expect(player.playing).toBe(true)
    context.currentTime = 0.15
    expect(player.playedMs()).toBeCloseTo(150)
    sources[0]?.end()
    expect(idle).toBe(0)
    sources[1]?.end()
    expect(idle).toBe(1)
    expect(player.playing).toBe(false)
  })

  it('counts all of the answer when each chunk played', () => {
    const { context, sources } = fakeContext()
    const player = browserPcmPlayer({ context: () => context })
    expect(player.playedMs()).toBe(0)
    context.currentTime = 1
    player.enqueue(new Int16Array(2400), 24000)
    context.currentTime = 1.1
    sources[0]?.end()
    context.currentTime = 5
    expect(player.playedMs()).toBeCloseTo(100)
    player.enqueue(new Int16Array(2400), 24000)
    context.currentTime = 5.05
    expect(player.playedMs()).toBeCloseTo(50)
    sources[1]?.end()
    player.clear()
    expect(player.playedMs()).toBe(0)
  })

  it('clears the chunks that wait (barge-in)', () => {
    const { context, log } = fakeContext()
    const player = browserPcmPlayer({ context: () => context })
    player.enqueue(new Int16Array(240), 24000)
    player.enqueue(new Int16Array(240), 24000)
    player.clear()
    expect(log.filter(line => line === 'stop')).toHaveLength(2)
    expect(player.playing).toBe(false)
    expect(player.playedMs()).toBe(0)
  })
})

describe('browserPcmMicrophone', () => {
  it('loads the worklet, and sends PCM16 chunks at the rate of the model', async () => {
    const { context } = fakeContext()
    const { stream, stopped } = fakeStream()
    const modules: string[] = []
    const ports: { onmessage: ((event: { data: unknown }) => void) | null }[] = []
    const microphone = browserPcmMicrophone({
      getUserMedia: async () => stream,
      context: rate => {
        expect(rate).toBe(16000)
        return {
          ...context,
          audioWorklet: { addModule: async (url: string) => void modules.push(url) },
        }
      },
      worklet: () => {
        const port = { onmessage: null }
        ports.push(port)
        return { port, connect: () => {}, disconnect: () => {} }
      },
    })
    const chunks: Int16Array[] = []
    const capture = await microphone.start(16000, chunk => chunks.push(chunk))
    expect(modules).toHaveLength(1)
    ports[0]?.onmessage?.({ data: Float32Array.from([0, 1, -1]) })
    expect(Array.from(chunks[0] ?? [])).toEqual([0, 32767, -32768])
    capture.stop()
    expect(stopped).toEqual(['track'])
  })

  it('stops the track when the worklet does not load', async () => {
    const { context, log } = fakeContext()
    const { stream, stopped } = fakeStream()
    const microphone = browserPcmMicrophone({
      getUserMedia: async () => stream,
      context: () => ({
        ...context,
        audioWorklet: {
          addModule: async () => {
            throw new Error('The policy blocks the module')
          },
        },
      }),
    })
    await expect(microphone.start(16000, () => {})).rejects.toThrow('The policy blocks')
    expect(stopped).toEqual(['track'])
    expect(log).toContain('close')
  })

  it('stops the track when the browser gives no context at the rate', async () => {
    const { stream, stopped } = fakeStream()
    const microphone = browserPcmMicrophone({
      getUserMedia: async () => stream,
      context: () => {
        throw new Error('No such rate')
      },
    })
    await expect(microphone.start(16000, () => {})).rejects.toThrow('No such rate')
    expect(stopped).toEqual(['track'])
  })

  it('closes the context one time when it stops two times', async () => {
    const { context, log } = fakeContext()
    const { stream, stopped } = fakeStream()
    const microphone = browserPcmMicrophone({
      getUserMedia: async () => stream,
      context: () => ({ ...context, audioWorklet: { addModule: async () => {} } }),
      worklet: () => ({ port: { onmessage: null }, connect: () => {}, disconnect: () => {} }),
    })
    const capture = await microphone.start(16000, () => {})
    capture.stop()
    capture.stop()
    expect(log.filter(line => line === 'close')).toHaveLength(1)
    expect(stopped).toEqual(['track'])
  })

  it('floatToPcm16 clamps the samples', () => {
    expect(Array.from(floatToPcm16(Float32Array.from([2, -2, 0.5])))).toEqual([
      32767, -32768, 16384,
    ])
  })
})

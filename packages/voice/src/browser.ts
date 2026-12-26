// The microphone and the outputs of the browser, on Web Audio. Each one gives an amplitude
// source through an AnalyserNode (ADR 0005). Each browser API is injected, so tests run with
// fakes; the defaults use the APIs of the browser.
import { onAbort } from './abort'
import { analyserAmplitude, mediaStreamAmplitude } from './amplitude'
import type { AmplitudeSource, AnalyserLike } from './amplitude'
import type { PcmCapture, PcmMicrophone, PcmPlayer } from './session'
import type { AudioPlayer, AudioRecording, Microphone, Playback } from './types'

/** The members of an AudioBuffer that the outputs use. */
export interface AudioBufferLike {
  readonly duration: number
  getChannelData(channel: number): Float32Array
}

interface NodeLike {
  connect(destination: object): unknown
  disconnect(): void
}

/** The members of an AudioBufferSourceNode that the outputs use. */
export interface BufferSourceLike {
  buffer: object | null
  addEventListener(type: 'ended', listener: () => void): void
  connect(destination: object): unknown
  start(when?: number): void
  stop(): void
}

/** The members of an AudioContext that the microphone and the outputs use. */
export interface AudioContextLike {
  readonly currentTime: number
  readonly destination: object
  readonly state: string
  resume(): Promise<void>
  close(): Promise<void>
  createAnalyser(): AnalyserLike & NodeLike & { smoothingTimeConstant: number }
  createMediaStreamSource(stream: MediaStream): NodeLike
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>
  createBufferSource(): BufferSourceLike
}

/** The members of a MediaRecorder that the microphone uses. */
export interface RecorderLike {
  readonly mimeType: string
  readonly state: string
  addEventListener(type: 'dataavailable' | 'stop', listener: (event: { data?: Blob }) => void): void
  start(): void
  stop(): void
}

type GetUserMedia = (constraints: MediaStreamConstraints) => Promise<MediaStream>

const browserGetUserMedia: GetUserMedia = constraints =>
  navigator.mediaDevices.getUserMedia(constraints)

const AUDIO: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
}

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop())

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Makes the audio nodes of an open microphone. When a step fails, the caller gets no object to
 * close, so this stops the microphone and closes the context.
 */
async function openNodes<C extends AudioContextLike, T>(
  stream: MediaStream,
  makeContext: () => C,
  setup: (context: C) => T | Promise<T>,
): Promise<T> {
  let context: C | null = null
  try {
    context = makeContext()
    return await setup(context)
  } catch (error) {
    stopTracks(stream)
    void context?.close()
    throw error
  }
}

export interface BrowserMicrophoneOptions {
  getUserMedia?: GetUserMedia
  /** Makes the AudioContext of the level. The default is `new AudioContext()`. */
  context?: () => AudioContextLike
  /** Makes the recorder. The default is `new MediaRecorder(stream)`. */
  recorder?: (stream: MediaStream) => RecorderLike
}

/** The microphone of the browser: it records clips with MediaRecorder. */
export function browserMicrophone(options: BrowserMicrophoneOptions = {}): Microphone {
  const getUserMedia = options.getUserMedia ?? browserGetUserMedia
  const makeContext: () => AudioContextLike = options.context ?? (() => new AudioContext())
  const makeRecorder: (stream: MediaStream) => RecorderLike =
    options.recorder ?? (stream => new MediaRecorder(stream))
  return {
    async record({ signal } = {}): Promise<AudioRecording> {
      const stream = await getUserMedia(AUDIO)
      if (signal?.aborted) {
        stopTracks(stream)
        throw abortError()
      }
      const { context, level, recorder } = await openNodes(stream, makeContext, context => ({
        context,
        level: mediaStreamAmplitude(context, stream),
        recorder: makeRecorder(stream),
      }))
      const chunks: Blob[] = []
      const stopped = new Promise<void>(resolve =>
        recorder.addEventListener('stop', () => resolve()),
      )
      recorder.addEventListener('dataavailable', event => {
        if (event.data && event.data.size > 0) chunks.push(event.data)
      })
      let closed = false
      const close = () => {
        if (closed) return
        closed = true
        if (recorder.state !== 'inactive') recorder.stop()
        level.close()
        stopTracks(stream)
        void context.close()
      }
      signal?.addEventListener('abort', close, { once: true })
      try {
        recorder.start()
      } catch (error) {
        close()
        throw error
      }
      return {
        amplitude: level,
        async stop() {
          const done = stopped
          close()
          await done
          return new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
        },
        cancel: close,
      }
    },
  }
}

/** An analyser between a node and the speakers, as an amplitude source. */
function outputAnalyser(context: AudioContextLike): {
  input: object
  amplitude: AmplitudeSource
} {
  const analyser = context.createAnalyser()
  analyser.fftSize = 512
  analyser.smoothingTimeConstant = 0.6
  analyser.connect(context.destination)
  return { input: analyser, amplitude: analyserAmplitude(analyser) }
}

export interface BrowserPlayerOptions {
  /** Makes the AudioContext of the output, once. The default is `new AudioContext()`. */
  context?: () => AudioContextLike
}

/** The output of the browser for clips: it decodes each clip and plays it through an analyser. */
export function browserPlayer(options: BrowserPlayerOptions = {}): AudioPlayer {
  const makeContext: () => AudioContextLike = options.context ?? (() => new AudioContext())
  let context: AudioContextLike | null = null
  return {
    async play(audio, { signal } = {}): Promise<Playback> {
      context ??= makeContext()
      if (context.state === 'suspended') await context.resume()
      const buffer = await context.decodeAudioData(await audio.arrayBuffer())
      const { input, amplitude } = outputAnalyser(context)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(input)
      const done = new Promise<void>(resolve => source.addEventListener('ended', () => resolve()))
      let stopped = false
      const stop = () => {
        if (stopped) return
        stopped = true
        source.stop()
      }
      source.start(0)
      onAbort(signal, stop)
      return { done, stop, amplitude }
    },
  }
}

/** PCM16 samples as float samples from -1 to 1. */
function pcm16ToFloat(pcm: Int16Array): Float32Array {
  return Float32Array.from(pcm, sample => sample / 0x8000)
}

/** Float samples from -1 to 1 as PCM16 samples. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  return Int16Array.from(samples, sample => {
    const clamped = Math.max(-1, Math.min(1, sample))
    return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
  })
}

/** The output of the browser for the duplex mode: it plays PCM16 chunks in order. */
export function browserPcmPlayer(options: BrowserPlayerOptions = {}): PcmPlayer {
  const makeContext: () => AudioContextLike = options.context ?? (() => new AudioContext())
  let output: { context: AudioContextLike; input: object; amplitude: AmplitudeSource } | null = null
  const open = () => {
    if (output) return output
    const context = makeContext()
    output = { context, ...outputAnalyser(context) }
    return output
  }
  const playing = new Set<BufferSourceLike>()
  const idle = new Set<() => void>()
  /** The time of the context when the next chunk starts. */
  let nextAt = 0
  /** The time of the context when the current answer started, or null. */
  let startedAt: number | null = null
  /** The milliseconds of the last answer, when each of its chunks played. */
  let endedMs = 0
  return {
    get amplitude() {
      return open().amplitude
    },
    get playing() {
      return playing.size > 0
    },
    enqueue(pcm, sampleRate) {
      const { context, input } = open()
      if (context.state === 'suspended') void context.resume()
      const buffer = context.createBuffer(1, pcm.length, sampleRate)
      buffer.getChannelData(0).set(pcm16ToFloat(pcm))
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(input)
      const at = Math.max(nextAt, context.currentTime)
      startedAt ??= at
      nextAt = at + buffer.duration
      playing.add(source)
      source.addEventListener('ended', () => {
        if (!playing.delete(source) || playing.size > 0) return
        endedMs = startedAt === null ? 0 : (nextAt - startedAt) * 1000
        startedAt = null
        for (const listener of [...idle]) listener()
      })
      source.start(at)
    },
    clear() {
      const sources = [...playing]
      playing.clear()
      for (const source of sources) source.stop()
      nextAt = 0
      startedAt = null
      endedMs = 0
    },
    playedMs() {
      if (startedAt === null || !output) return endedMs
      return Math.max(0, (output.context.currentTime - startedAt) * 1000)
    },
    onIdle(listener) {
      idle.add(listener)
      return () => idle.delete(listener)
    },
    close() {
      this.clear()
      void output?.context.close()
      output = null
    },
  }
}

/** The members of an AudioWorkletNode that the PCM microphone uses. */
export interface WorkletNodeLike {
  port: { onmessage: ((event: { data: unknown }) => void) | null }
  connect(destination: object): unknown
  disconnect(): void
}

/** An AudioContext that can load an AudioWorklet module. */
export interface WorkletContextLike extends AudioContextLike {
  audioWorklet: { addModule(url: string): Promise<void> }
}

const PROCESSOR = 'foreman-pcm'

/** The worklet: it sends the microphone samples to the page in chunks of 2048. */
const PROCESSOR_SOURCE = `
class ForemanPcm extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(2048); this.size = 0 }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.size++] = channel[i]
      if (this.size === this.buffer.length) {
        this.port.postMessage(this.buffer.slice(0))
        this.size = 0
      }
    }
    return true
  }
}
registerProcessor('${PROCESSOR}', ForemanPcm)
`

function browserWorklet(context: WorkletContextLike): WorkletNodeLike {
  if (!(context instanceof BaseAudioContext))
    throw new Error('browserPcmMicrophone: give `worklet` with a context that is not Web Audio')
  const node = new AudioWorkletNode(context, PROCESSOR)
  const port: WorkletNodeLike['port'] = { onmessage: null }
  node.port.onmessage = event => port.onmessage?.({ data: event.data })
  return {
    port,
    connect: destination => (destination instanceof AudioNode ? node.connect(destination) : null),
    disconnect: () => node.disconnect(),
  }
}

/** Loads the worklet of the microphone into the context. */
async function addProcessor(context: WorkletContextLike): Promise<void> {
  const url = URL.createObjectURL(new Blob([PROCESSOR_SOURCE], { type: 'text/javascript' }))
  try {
    await context.audioWorklet.addModule(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export interface BrowserPcmMicrophoneOptions {
  getUserMedia?: GetUserMedia
  /** Makes the AudioContext at the sample rate of the model. The default is `new AudioContext`. */
  context?: (sampleRate: number) => WorkletContextLike
  /** Makes the worklet node. The default is an AudioWorkletNode. */
  worklet?: (context: WorkletContextLike) => WorkletNodeLike
}

/** The microphone of the browser for the duplex mode: PCM16 chunks through an AudioWorklet. */
export function browserPcmMicrophone(options: BrowserPcmMicrophoneOptions = {}): PcmMicrophone {
  const getUserMedia = options.getUserMedia ?? browserGetUserMedia
  const makeContext: (sampleRate: number) => WorkletContextLike =
    options.context ?? (sampleRate => new AudioContext({ sampleRate }))
  const makeWorklet = options.worklet ?? browserWorklet
  return {
    async start(sampleRate, onChunk): Promise<PcmCapture> {
      const stream = await getUserMedia(AUDIO)
      const { context, level, source, node } = await openNodes(
        stream,
        () => makeContext(sampleRate),
        async context => {
          await addProcessor(context)
          return {
            context,
            level: mediaStreamAmplitude(context, stream),
            source: context.createMediaStreamSource(stream),
            node: makeWorklet(context),
          }
        },
      )
      node.port.onmessage = event => {
        if (event.data instanceof Float32Array) onChunk(floatToPcm16(event.data))
      }
      source.connect(node)
      let stopped = false
      return {
        amplitude: level,
        stop() {
          if (stopped) return
          stopped = true
          node.port.onmessage = null
          source.disconnect()
          node.disconnect()
          level.close()
          stopTracks(stream)
          void context.close()
        },
      }
    },
  }
}

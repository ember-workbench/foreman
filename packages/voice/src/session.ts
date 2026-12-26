// VoiceSession: the controller of the voice of one chat. It drives the voice machine (ADR 0035)
// with the adapters: speech to text and text to speech turn by turn, or a realtime model in
// duplex with barge-in. The VoiceButton calls it; the SpeechIndicator reads `machine` and
// `amplitude`.
import { silentAmplitude, switchAmplitude } from './amplitude'
import type { AmplitudeSource } from './amplitude'
import { VoiceMachine } from './machine'
import type { VoiceState } from './machine'
import type {
  RealtimeConnectOptions,
  RealtimeEvent,
  RealtimeSession,
  RealtimeVoice,
} from './realtime'
import type { Playback, SpeechSession, SpeechToText, TextToSpeech, Transcript } from './types'

/** The microphone of the duplex mode: it gives PCM16 chunks all the time. */
export interface PcmMicrophone {
  start(sampleRate: number, onChunk: (pcm: Int16Array) => void): Promise<PcmCapture>
}

export interface PcmCapture {
  stop(): void
  readonly amplitude: AmplitudeSource
}

/** The output of the duplex mode: it plays PCM16 chunks in order. */
export interface PcmPlayer {
  enqueue(pcm: Int16Array, sampleRate: number): void
  /** Drops the chunks that wait and stops at once (barge-in). */
  clear(): void
  /** The milliseconds of the current answer that played. */
  playedMs(): number
  /** True while a chunk plays or waits. */
  readonly playing: boolean
  /** Calls `listener` each time that the last chunk ends. */
  onIdle(listener: () => void): () => void
  readonly amplitude: AmplitudeSource
  close(): void
}

/** What the host does with a final transcript: nothing, or give a reply to speak. */
export type TranscriptHandler = (
  text: string,
) => Promise<string | null | undefined | void> | string | null | undefined | void

export interface VoiceSessionOptions {
  stt?: SpeechToText
  tts?: TextToSpeech
  realtime?: RealtimeVoice
  pcmMicrophone?: PcmMicrophone
  pcmPlayer?: PcmPlayer
  /** The language of the speech to text. */
  language?: string
  /** The voice of the text to speech (the `voice` of a livery persona). */
  voice?: string
  /** Gets each final transcript of the user. A text that it gives, the session speaks. */
  onTranscript?: TranscriptHandler
  /** Gets each partial transcript of the user. */
  onPartial?: (transcript: Transcript) => void
  /** Gets each event of the realtime session (for example the transcripts of both sides). */
  onRealtimeEvent?: (event: RealtimeEvent) => void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export class VoiceSession {
  readonly machine = new VoiceMachine()
  /** The level of the microphone while it listens, and of the output while it speaks. */
  readonly amplitude: AmplitudeSource
  readonly #options: VoiceSessionOptions
  #listening: SpeechSession | null = null
  #opening: Promise<void> | null = null
  #playback: Playback | null = null
  #realtime: RealtimeSession | null = null
  #capture: PcmCapture | null = null
  #responseDone = false
  #stopIdle: (() => void) | null = null
  /** Changes on each cancel, so that old async steps do nothing. */
  #generation = 0
  /** Changes on each speech and on each stop of one, so that an old speech does nothing. */
  #speech = 0

  constructor(options: VoiceSessionOptions) {
    this.#options = options
    this.amplitude = switchAmplitude(() => this.#source())
  }

  /** The name of the state of the machine. */
  get state(): VoiceState {
    return this.machine.value
  }

  /**
   * The message of the failure in the `error` state, or null. It reads the state first, so a
   * framework that tracks the machine (Ember) renders it again on each change.
   */
  get error(): string | null {
    return this.machine.value === 'error' ? this.machine.error : null
  }

  /** How many times the user spoke over the output. It reads the state first, as `error`. */
  get bargeIns(): number {
    void this.machine.value
    return this.machine.bargeIns
  }

  #source(): AmplitudeSource {
    switch (this.machine.value) {
      case 'listening':
        return this.#input() ?? silentAmplitude
      case 'speaking':
        return this.#output() ?? silentAmplitude
      default:
        return silentAmplitude
    }
  }

  #input(): AmplitudeSource | undefined {
    return this.#listening?.amplitude ?? this.#capture?.amplitude ?? this.#realtime?.media?.input
  }

  #output(): AmplitudeSource | undefined {
    return (
      this.#playback?.amplitude ??
      this.#realtime?.media?.output ??
      this.#options.pcmPlayer?.amplitude
    )
  }

  #fail(error: unknown): void {
    this.#release()
    if (this.machine.can['fail']) this.machine.fail(messageOf(error))
  }

  /** Opens the microphone (turn by turn). */
  listen(): Promise<void> {
    if (!this.machine.can['listen']) return Promise.resolve()
    const { stt } = this.#options
    this.machine.listen()
    const generation = this.#generation
    const opening = (async () => {
      try {
        if (!stt) throw new Error('The voice session has no speech-to-text adapter')
        const session = await stt.listen(
          this.#options.language ? { language: this.#options.language } : {},
        )
        if (generation !== this.#generation) return session.cancel()
        this.#listening = session
        if (this.#options.onPartial) session.onTranscript(this.#options.onPartial)
        session.onTranscript(({ text, utterance }) => {
          if (utterance && generation === this.#generation) void this.#utterance(text, generation)
        })
      } catch (error) {
        if (generation === this.#generation) this.#fail(error)
      }
    })()
    this.#opening = opening
    // A listen that was cancelled can end after the next one started.
    return opening.finally(() => {
      if (this.#opening === opening) this.#opening = null
    })
  }

  /**
   * Closes the microphone, gives the transcript to `onTranscript`, and starts to speak its
   * reply. Gives the transcript, or null. It does not wait for the end of the reply.
   */
  async stopListening(): Promise<string | null> {
    await this.#opening
    const session = this.#listening
    if (!session || !this.machine.can['transcribe']) return null
    this.#listening = null
    this.machine.transcribe()
    const generation = this.#generation
    try {
      const text = await session.stop()
      if (generation !== this.#generation) return null
      const reply = text ? await this.#options.onTranscript?.(text) : null
      if (generation !== this.#generation) return text
      this.#answer(reply)
      return text
    } catch (error) {
      if (generation === this.#generation) this.#fail(error)
      return null
    }
  }

  /** Speaks the reply of the host. With no reply, the turn ends. */
  #answer(reply: Awaited<ReturnType<TranscriptHandler>>): void {
    if (typeof reply === 'string' && reply !== '' && this.#options.tts) void this.speak(reply)
    else if (this.machine.can['finish']) this.machine.finish()
  }

  /**
   * A pause ended a text and the microphone stays open, or a realtime session gave the text of
   * the user: gives the text to `onTranscript`. The session does not speak a reply here.
   */
  async #utterance(text: string, generation: number): Promise<void> {
    try {
      await this.#options.onTranscript?.(text)
    } catch (error) {
      if (generation === this.#generation) this.#fail(error)
    }
  }

  /** Speaks a text with the text-to-speech adapter. Resolves when the speech ends. */
  async speak(text: string): Promise<void> {
    if (!this.machine.can['speak']) return
    const { tts, voice } = this.#options
    this.machine.speak()
    const speech = ++this.#speech
    try {
      if (!tts) throw new Error('The voice session has no text-to-speech adapter')
      const playback = await tts.speak(text, voice ? { voice } : {})
      if (speech !== this.#speech) return playback.stop()
      this.#playback = playback
      await playback.done
      if (speech !== this.#speech) return
      this.#playback = null
      if (this.machine.can['finishSpeaking']) this.machine.finishSpeaking()
    } catch (error) {
      if (speech === this.#speech) this.#fail(error)
    }
  }

  /** Stops the speech at once. */
  stopSpeaking(): void {
    this.#stopSpeech()
    if (this.machine.can['finishSpeaking']) this.machine.finishSpeaking()
  }

  /** The toggle mode: listen, stop listening, or stop the speech. */
  async toggle(): Promise<void> {
    switch (this.machine.value) {
      case 'idle':
        return this.listen()
      case 'listening':
        return void (await this.stopListening())
      case 'speaking':
        return this.stopSpeaking()
      case 'error':
        return this.reset()
      default:
        return
    }
  }

  /**
   * Opens a realtime session (duplex mode). A session that carries its audio itself (WebRTC,
   * with `media`) needs no PCM microphone and no PCM player.
   */
  async connect(): Promise<void> {
    if (!this.machine.can['connect']) return
    const { realtime } = this.#options
    this.machine.connect()
    const generation = this.#generation
    try {
      if (!realtime) throw new Error('The voice session has no realtime adapter')
      const session = await realtime.connect(this.#connectOptions())
      if (generation !== this.#generation) return session.close()
      this.#realtime = session
      session.on(event => this.#onRealtime(event, generation))
      if (!session.media) await this.#openPcm(session, generation)
      if (generation !== this.#generation) return
      if (this.machine.can['connected']) this.machine.connected()
    } catch (error) {
      if (generation === this.#generation) this.#fail(error)
    }
  }

  #connectOptions(): RealtimeConnectOptions {
    const { pcmPlayer } = this.#options
    return pcmPlayer ? { playedMs: () => pcmPlayer.playedMs() } : {}
  }

  /** Connects the PCM microphone and the PCM player to a session that has no `media`. */
  async #openPcm(session: RealtimeSession, generation: number): Promise<void> {
    const { pcmMicrophone, pcmPlayer } = this.#options
    if (!pcmMicrophone || !pcmPlayer)
      throw new Error('The voice session needs a PCM microphone and a PCM player')
    this.#stopIdle = pcmPlayer.onIdle(() => this.#onOutputIdle())
    const capture = await pcmMicrophone.start(session.inputRate, pcm => session.sendAudio(pcm))
    if (generation !== this.#generation) return capture.stop()
    this.#capture = capture
  }

  #onRealtime(event: RealtimeEvent, generation: number): void {
    if (generation !== this.#generation) return
    this.#options.onRealtimeEvent?.(event)
    switch (event.type) {
      case 'transcript':
        if (event.role === 'user' && event.final) void this.#utterance(event.text, generation)
        return
      case 'error':
        return this.#fail(event.message)
      case 'close':
        if (this.machine.value !== 'error' && this.machine.can['disconnect']) this.disconnect()
        return
      default:
        this.#onTurn(event)
    }
  }

  /** The events that move the turn: the end of the speech of the user, and the answer. */
  #onTurn(event: RealtimeEvent): void {
    const m = this.machine
    switch (event.type) {
      case 'speech-stopped':
        if (m.can['transcribe']) m.transcribe()
        return
      case 'audio':
        this.#responseDone = false
        this.#options.pcmPlayer?.enqueue(event.pcm, event.sampleRate)
        return this.#onOutputStarted()
      case 'interrupted':
        return this.#onInterrupted()
      case 'response-done':
        return this.#onResponseDone()
      case 'output-started':
        return this.#onOutputStarted()
      case 'output-stopped':
        if (m.value === 'speaking') m.finishSpeaking()
    }
  }

  #onInterrupted(): void {
    this.#options.pcmPlayer?.clear()
    if (this.machine.can['bargeIn']) this.machine.bargeIn()
  }

  #onOutputStarted(): void {
    if (this.machine.value !== 'speaking' && this.machine.can['speak']) this.machine.speak()
  }

  #onResponseDone(): void {
    const m = this.machine
    this.#responseDone = true
    // With media (WebRTC), the speech ends on output-stopped, after response-done.
    const played = !this.#realtime?.media && !this.#options.pcmPlayer?.playing
    if (m.value === 'speaking' && played) m.finishSpeaking()
    else if (m.value === 'thinking') m.finish()
  }

  #onOutputIdle(): void {
    if (this.#responseDone && this.machine.value === 'speaking') this.machine.finishSpeaking()
  }

  /** Barge-in from the button: stops the answer and listens. */
  interrupt(): void {
    if (this.#realtime) this.#realtime.interrupt()
    else this.stopSpeaking()
  }

  /** Closes the realtime session, the microphone and the output. */
  disconnect(): void {
    this.#release()
    if (this.machine.can['disconnect']) this.machine.disconnect()
  }

  /** Stops each step at once and goes back to idle. */
  cancel(): void {
    this.#release()
    if (this.machine.can['cancel']) this.machine.cancel()
  }

  /** From the error state, goes back to idle. */
  reset(): void {
    this.#release()
    if (this.machine.can['reset']) this.machine.reset()
  }

  /** Stops the speech that plays, and the speech that still has no audio. */
  #stopSpeech(): void {
    this.#speech += 1
    const playback = this.#playback
    this.#playback = null
    playback?.stop()
  }

  #release(): void {
    this.#generation += 1
    this.#listening?.cancel()
    this.#listening = null
    this.#stopSpeech()
    this.#capture?.stop()
    this.#capture = null
    this.#stopIdle?.()
    this.#stopIdle = null
    this.#options.pcmPlayer?.clear()
    const realtime = this.#realtime
    this.#realtime = null
    realtime?.close()
    this.#responseDone = false
  }
}

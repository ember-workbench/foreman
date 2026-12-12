# Voice

`@foreman-ts/voice` has speech to text, text to speech, realtime duplex with barge-in, and the
amplitude source of the speech indicator. The components `VoiceButton` and `SpeechIndicator`
are in `@foreman-ts/ember`.

## The voice session

`VoiceSession` drives the voice machine (`VoiceMachine`: `idle`, `connecting`, `listening`,
`thinking`, `speaking`, `error`) with the adapters.

```ts
import { VoiceSession, webSpeechRecognition, webSpeechSynthesis } from '@foreman-ts/voice'

const voice = new VoiceSession({
  stt: webSpeechRecognition(),
  tts: webSpeechSynthesis(),
  // The machine is `thinking` while this runs. The session speaks the text that it gives.
  onTranscript: async text => {
    await chatSession.send(text)
    return null
  },
})
```

```gts
import { Chat, SpeechIndicator, VoiceButton } from '@foreman-ts/ember'

const VoiceChat = <template>
  <Chat @session={{chatSession}}>
    <:actions><VoiceButton @session={{voice}} @mode='toggle' /></:actions>
  </Chat>
  <SpeechIndicator
    @machine={{voice.machine}}
    @amplitude={{voice.amplitude}}
    @preset='orb'
    @nonce={{nonce}}
  />
</template>
```

`VoiceButton` has the modes `push-to-talk`, `toggle` and `duplex`. It binds no `style`
attribute, so a strict Content Security Policy allows it (ADR 0187). The
[live demo](https://ember-workbench.dev/foreman/guide/demo) uses Web Speech when the browser has it.

## The adapters

| Kind                 | Adapters                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| Speech to text, live | `webSpeechRecognition`, `deepgramLive`, `clipSpeechToText({ microphone, transcriber })`                         |
| Text to speech, live | `webSpeechSynthesis`, `clipTextToSpeech({ synthesizer, player })`                                               |
| Clip transcribers    | `openAITranscriber`, `elevenLabsTranscriber`, `deepgramTranscriber`, `whisperCppTranscriber`, `wasmTranscriber` |
| Clip synthesizers    | `openAISynthesizer`, `elevenLabsSynthesizer`, `deepgramSynthesizer`, `kokoroSynthesizer`, `piperSynthesizer`    |
| Realtime duplex      | `openAIRealtimeWebRTC` (WebRTC), `openAIRealtime` and `geminiLive` (WebSocket)                                  |
| Browser audio        | `browserMicrophone`, `browserPlayer`, `browserPcmMicrophone`, `browserPcmPlayer`                                |

Do not put a real API key in a page. Give the adapters an ephemeral token that your server
makes, or point `baseUrl` or `url` at a proxy.

## Deepgram live

`deepgramLive` streams PCM16 from the microphone to Deepgram over a WebSocket (ADR 0160). It
gives the interim results as partial transcripts and the final results as final transcripts.

```ts
import { browserPcmMicrophone, deepgramLive } from '@foreman-ts/voice'

const stt = deepgramLive({ apiKey: deepgramToken, microphone: browserPcmMicrophone() })
```

The default model is `nova-3`. The adapter sends `KeepAlive` each 5 s (`keepAliveMs`). On a
stop, it sends `CloseStream` and waits up to 3 s for the last results (`closeTimeoutMs`).

## The open microphone

With `endOnSilence`, `clipSpeechToText` keeps the microphone open. The user speaks, and each
pause sends the clip to the transcriber. A pause is a level under `level` for `ms`
milliseconds, after speech. A new clip starts at once, so the machine stays `listening`.

```ts
import { VoiceSession, browserMicrophone, clipSpeechToText } from '@foreman-ts/voice'
import { whisperCppTranscriber } from '@foreman-ts/voice'

const voice = new VoiceSession({
  stt: clipSpeechToText({
    microphone: browserMicrophone(),
    transcriber: whisperCppTranscriber({ baseUrl: 'http://localhost:8080' }),
    endOnSilence: { ms: 1200, level: 0.05 },
  }),
  // It gets the text of each pause. The session does not speak a reply while it listens.
  onTranscript: text => void chatSession.send(text),
})
```

Silence with no speech before it sends nothing. A stop (`stopListening()`, or the
`VoiceButton` in `toggle` mode) sends the clip in progress if it has speech. The `toggle` mode
is the open microphone with a tap to stop.

## Whisper in the browser

`wasmTranscriber({ load })` runs a model in the page. `@foreman-ts/voice/transformers` has a
loader for transformers.js Whisper (ADR 0161). Install `@huggingface/transformers`: it is an
optional peer dependency.

```ts
import { browserMicrophone, clipSpeechToText, wasmTranscriber } from '@foreman-ts/voice'
import { transformersWhisper } from '@foreman-ts/voice/transformers'

const stt = clipSpeechToText({
  microphone: browserMicrophone(),
  transcriber: wasmTranscriber({
    load: transformersWhisper({ model: 'onnx-community/whisper-tiny.en' }),
  }),
})
```

The loader imports transformers.js and gets the weights from the Hugging Face Hub on the first
clip. `device` (`wasm` or `webgpu`) and `dtype` go to transformers.js. For another WASM model,
give your own `load`.

## Duplex and barge-in

`openAIRealtimeWebRTC` connects to OpenAI Realtime over WebRTC (ADR 0163). The microphone and the
answer are tracks of the call, so the session needs no PCM microphone and no PCM player.
`voice.connect()` opens the call.

```ts
import { VoiceSession, openAIRealtimeWebRTC } from '@foreman-ts/voice'

const voice = new VoiceSession({ realtime: openAIRealtimeWebRTC({ apiKey: ephemeralToken }) })
```

The model of the call comes from the ephemeral token. `openAIRealtime` and `geminiLive` use a
WebSocket. Give them `pcmMicrophone: browserPcmMicrophone()` and `pcmPlayer: browserPcmPlayer()`
in the `VoiceSession` options.

When the user speaks over the answer, the session clears the output, and the machine goes from
`speaking` to `listening`.

## The speech indicator

The indicator reads the amplitude on each animation frame. It has the presets `orb`, `bars`,
`ring` and `waveform`, and `@component` for your own component. A livery sets its colors with
the `--foreman-indicator-*` custom properties.

| Argument         | What it does                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@nonce`         | The nonce of a strict Content Security Policy. The CSS goes in one style element with this nonce, and the indicator binds no `style` attribute (ADR 0162). |
| `@reducedMotion` | `true` or `false` fixes the motion. With no value, the indicator follows `prefers-reduced-motion`, also when the user changes it (ADR 0164).               |
| `@matchMedia`    | Replaces `window.matchMedia`, for tests (`FakeMediaQuery`).                                                                                                |

## Live tests

The recordings of the unit tests are written from the documentation of each API. The live
tests use the real services. The gate does not run them.

| Script                          | Needs              | Checks                              |
| ------------------------------- | ------------------ | ----------------------------------- |
| `pnpm test:live:voice`          | `DEEPGRAM_API_KEY` | `deepgramLive`                      |
| `pnpm test:live:voice-realtime` | `OPENAI_API_KEY`   | `openAIRealtime` over the WebSocket |
| `pnpm test:live:voice-local`    | The network        | The transformers.js loader          |

No live test runs the WebRTC path: it needs a browser.

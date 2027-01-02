# @foreman-ts/voice

## 0.3.0

### Patch Changes

- @foreman-ts/machines@0.3.0
  - @foreman-ts/protocol@0.3.0

## 0.2.0

### Minor Changes

- 041c33e: Add `endOnSilence: { ms, level }` to `clipSpeechToText`. The microphone stays open: each pause after speech sends the clip to the transcriber and starts a new clip. `VoiceSession` gives the text to `onTranscript` and stays `listening`. A stop sends the clip in progress if it has speech. Silence with no speech sends nothing.

### Patch Changes

- @foreman-ts/machines@0.2.0
  - @foreman-ts/protocol@0.2.0

## 0.1.0

### Minor Changes

- 60f5d2f: The first release of Foreman: the agent runtime, the providers and agent adapters, the skill stores, the server, the Ember components, the voice, the CLI, the inspector, the evals and the memory.

### Patch Changes

- Updated dependencies [60f5d2f]
  - @foreman-ts/machines@0.1.0
  - @foreman-ts/protocol@0.1.0

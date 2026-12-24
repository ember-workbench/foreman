// <SpeechIndicator>: the audio-reactive indicator (ADR 0005, ADR 0037). It reads the amplitude
// on each animation frame and writes it into CSS custom properties of its element, so it does
// not render again on each frame. The state comes from the voice machine.
import Component from '@glimmer/component'
import { tracked } from '@glimmer/tracking'
import { registerDestructor } from '@ember/destroyable'
import type Owner from '@ember/owner'
import { modifier } from 'ember-modifier'
import type { ComponentLike } from '@glint/template'
import { SwitchyardAnnouncer } from '@switchyard-ts/ember'
import type { INDICATOR_PRESETS } from '@foreman-ts/protocol'
import type { AmplitudeSource, VoiceMachine, VoiceState } from '@foreman-ts/voice'
import { styleSheet } from '../livery/style-sheet.ts'

/** A preset of the indicator, as in the livery persona. */
export type IndicatorPreset = (typeof INDICATOR_PRESETS)[number]

/** Schedules the animation frames. The default is `requestAnimationFrame`. */
export interface FrameScheduler {
  request(callback: (time: number) => void): number
  cancel(id: number): void
}

/** The arguments of a host component in the slot of the indicator. */
export interface SpeechIndicatorSlotSignature {
  Args: {
    state: VoiceState
    amplitude: AmplitudeSource
    /** The level now, from 0 to 1. Call it on each animation frame. */
    level: () => number
  }
}

export interface SpeechIndicatorSignature {
  Args: {
    /** The voice machine (`VoiceSession.machine`). */
    machine: VoiceMachine
    /** The amplitude source (`VoiceSession.amplitude`). */
    amplitude: AmplitudeSource
    /** The default is `orb`. */
    preset?: IndicatorPreset
    /** A host component in place of the preset. It gets `@state`, `@amplitude` and `@level`. */
    component?: ComponentLike<SpeechIndicatorSlotSignature>
    frames?: FrameScheduler
    /**
     * True or false fixes the motion. With no value, the indicator follows the
     * `prefers-reduced-motion` media query, and a change of it while the indicator shows.
     */
    reducedMotion?: boolean
    /** The default is `window.matchMedia`. Tests give a fake. */
    matchMedia?: MatchMedia
    /** Other labels, for each state. */
    labels?: Partial<Record<VoiceState, string>>
    /**
     * The nonce of a strict Content Security Policy, for the style element of the indicator.
     * With no nonce, the host must allow inline style elements.
     */
    nonce?: string
  }
  Element: HTMLDivElement
}

export const SPEECH_INDICATOR_LABELS: Record<VoiceState, string> = {
  idle: 'Voice is off',
  connecting: 'Connecting',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  error: 'Voice error',
}

/** The level of each state when the indicator does not follow the amplitude. */
const FIXED_LEVEL: Record<VoiceState, number> = {
  idle: 0,
  connecting: 0.2,
  listening: 0.5,
  thinking: 0.3,
  speaking: 0.6,
  error: 0,
}

const BANDS = 5
const WAVE_POINTS = 32

/** The color of each state, from the custom properties that a livery can set. */
const COLOR: Record<VoiceState, string> = {
  idle: 'var(--foreman-indicator-idle-color, var(--muted-foreground))',
  connecting: 'var(--foreman-indicator-idle-color, var(--muted-foreground))',
  listening:
    'var(--foreman-indicator-listening-color, var(--foreman-indicator-color, var(--primary)))',
  thinking: 'var(--foreman-indicator-thinking-color, var(--muted-foreground))',
  speaking:
    'var(--foreman-indicator-speaking-color, var(--foreman-indicator-color, var(--primary)))',
  error: 'var(--foreman-indicator-error-color, var(--destructive))',
}

const browserFrames: FrameScheduler = {
  request: callback => requestAnimationFrame(callback),
  cancel: id => cancelAnimationFrame(id),
}

/** The part of `window.matchMedia` that the indicator uses. */
export type MatchMedia = (query: string) => {
  readonly matches: boolean
  addEventListener(type: 'change', listener: (event: { matches: boolean }) => void): void
  removeEventListener(type: 'change', listener: (event: { matches: boolean }) => void): void
}

const browserMatchMedia = (): MatchMedia | undefined =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? query => window.matchMedia(query)
    : undefined

const LEVEL = 'var(--foreman-indicator-level, 0)'
const SIZE = 'var(--foreman-indicator-size, 3rem)'
const RADIUS = 'var(--foreman-indicator-radius, 9999px)'
const STROKE = 'var(--foreman-indicator-stroke, 3px)'

const ROOT = '.foreman-speech-indicator'

/**
 * The CSS of the indicator, in one style element with the nonce of the host (ADR 0146, ADR
 * 0162). Rules on the data attributes give the color of the state, the size of the preset and
 * the motion, so the template binds no `style`. Only the custom properties of the level change
 * on each frame, through the CSSOM.
 */
const SPEECH_INDICATOR_CSS = [
  `${ROOT} { display: inline-grid; place-items: center; vertical-align: middle;
    width: ${SIZE}; height: ${SIZE}; }`,
  `${ROOT}[data-preset='waveform'] { width: calc(${SIZE} * 2); }`,
  ...Object.entries(COLOR).map(
    ([state, color]) => `${ROOT}[data-state='${state}'] { color: ${color}; }`,
  ),
  `${ROOT}[data-motion='full'] { transition: color 150ms linear; }`,
  `${ROOT}[data-motion='full'] .foreman-speech-indicator-orb,
    ${ROOT}[data-motion='full'] .foreman-speech-indicator-ring {
    transition: transform 80ms linear, opacity 80ms linear; }`,
  `${ROOT} .foreman-speech-indicator-orb { display: block; width: 100%; height: 100%;
    border-radius: ${RADIUS}; background: currentColor;
    transform: scale(calc(0.55 + 0.45 * ${LEVEL})); opacity: calc(0.6 + 0.4 * ${LEVEL});
    box-shadow: 0 0 calc(${LEVEL} * 1.25rem) currentColor; }`,
  `${ROOT} .foreman-speech-indicator-ring { display: block; width: 100%; height: 100%;
    box-sizing: border-box; border-radius: ${RADIUS}; border: ${STROKE} solid currentColor;
    background: var(--foreman-indicator-track, transparent);
    transform: scale(calc(0.7 + 0.3 * ${LEVEL})); }`,
  `${ROOT} .foreman-speech-indicator-bars { display: flex; align-items: center;
    justify-content: center; gap: var(--foreman-indicator-gap, 12%); width: 100%;
    height: 100%; }`,
  `${ROOT} .foreman-speech-indicator-bar { display: block; width: 12%;
    border-radius: ${RADIUS}; background: currentColor; }`,
  ...Array.from(
    { length: BANDS },
    (_, band) => `${ROOT} .foreman-speech-indicator-bar:nth-child(${band + 1}) {
    height: calc(18% + 82% * var(--foreman-indicator-band-${band}, ${LEVEL})); }`,
  ),
  `${ROOT} .foreman-speech-indicator-wave { display: block; width: 100%; height: 100%;
    overflow: visible; }`,
  `${ROOT} .foreman-speech-indicator-wave polyline { fill: none; stroke: currentColor;
    stroke-width: ${STROKE}; stroke-linecap: round; stroke-linejoin: round;
    vector-effect: non-scaling-stroke; }`,
]
  .join('\n')
  .replace(/[ ]*\n[ ]+/g, ' ')

const BAR_INDEXES = Array.from({ length: BANDS }, (_, band) => band)

const FLAT_WAVE = Array.from(
  { length: WAVE_POINTS },
  (_, i) => `${((i / (WAVE_POINTS - 1)) * 100).toFixed(1)},20`,
).join(' ')

interface DrawSignature {
  Element: HTMLElement
  Args: {
    Positional: [
      amplitude: AmplitudeSource,
      frames: FrameScheduler,
      state: VoiceState,
      reduced: boolean,
      preset: string,
    ]
  }
}

/** Writes the level (and the bands or the wave) into the element, on each frame. */
const draw = modifier<DrawSignature>((element, [amplitude, frames, state, reduced, preset]) => {
  const write = (level: number) => {
    element.style.setProperty('--foreman-indicator-level', level.toFixed(3))
    element.dataset['level'] = level.toFixed(2)
  }
  const live = !reduced && (state === 'listening' || state === 'speaking')
  if (!live) {
    write(FIXED_LEVEL[state])
    for (let band = 0; band < BANDS; band++)
      element.style.removeProperty(`--foreman-indicator-band-${band}`)
    element.querySelector('polyline')?.setAttribute('points', FLAT_WAVE)
    return
  }
  let id = 0
  const frame = () => {
    write(amplitude.level())
    if (preset === 'bars')
      amplitude.bands(BANDS).forEach((value, band) => {
        element.style.setProperty(`--foreman-indicator-band-${band}`, value.toFixed(3))
      })
    if (preset === 'waveform') {
      const points = amplitude
        .waveform(WAVE_POINTS)
        .map(
          (value, i) =>
            `${((i / (WAVE_POINTS - 1)) * 100).toFixed(1)},${(20 - value * 18).toFixed(1)}`,
        )
      element.querySelector('polyline')?.setAttribute('points', points.join(' '))
    }
    id = frames.request(frame)
  }
  id = frames.request(frame)
  return () => frames.cancel(id)
})

export default class SpeechIndicator extends Component<SpeechIndicatorSignature> {
  /** The `prefers-reduced-motion` setting of the user, which can change while it shows. */
  @tracked prefersReducedMotion = false

  constructor(owner: Owner, args: SpeechIndicatorSignature['Args']) {
    super(owner, args)
    const query = (args.matchMedia ?? browserMatchMedia())?.('(prefers-reduced-motion: reduce)')
    if (!query) return
    this.prefersReducedMotion = query.matches
    const change = (event: { matches: boolean }) => (this.prefersReducedMotion = event.matches)
    query.addEventListener('change', change)
    registerDestructor(this, () => query.removeEventListener('change', change))
  }

  get state(): VoiceState {
    return this.args.machine.value
  }

  get preset(): IndicatorPreset | 'custom' {
    return this.args.component ? 'custom' : (this.args.preset ?? 'orb')
  }

  get reduced(): boolean {
    return this.args.reducedMotion ?? this.prefersReducedMotion
  }

  get motion(): 'reduced' | 'full' {
    return this.reduced ? 'reduced' : 'full'
  }

  get frames(): FrameScheduler {
    return this.args.frames ?? browserFrames
  }

  get labels(): Record<VoiceState, string> {
    return { ...SPEECH_INDICATOR_LABELS, ...this.args.labels }
  }

  get label(): string {
    return this.labels[this.state]
  }

  get isOrb(): boolean {
    return this.preset === 'orb'
  }
  get isBars(): boolean {
    return this.preset === 'bars'
  }
  get isRing(): boolean {
    return this.preset === 'ring'
  }
  get isWaveform(): boolean {
    return this.preset === 'waveform'
  }

  bars = BAR_INDEXES
  css = SPEECH_INDICATOR_CSS

  level = (): number => this.args.amplitude.level()

  <template>
    <div
      class='foreman-speech-indicator'
      data-test-speech-indicator
      data-state={{this.state}}
      data-preset={{this.preset}}
      data-motion={{this.motion}}
      data-level='0.00'
      role='img'
      aria-label={{this.label}}
      {{styleSheet this.css nonce=@nonce testId='speech-indicator-style'}}
      {{draw @amplitude this.frames this.state this.reduced this.preset}}
      ...attributes
    >
      {{#if @component}}
        <@component @state={{this.state}} @amplitude={{@amplitude}} @level={{this.level}} />
      {{else if this.isBars}}
        <span class='foreman-speech-indicator-bars'>
          {{#each this.bars}}
            <span class='foreman-speech-indicator-bar'></span>
          {{/each}}
        </span>
      {{else if this.isRing}}
        <span class='foreman-speech-indicator-ring'></span>
      {{else if this.isWaveform}}
        <svg
          class='foreman-speech-indicator-wave'
          viewBox='0 0 100 40'
          preserveAspectRatio='none'
          aria-hidden='true'
        >
          <polyline points={{FLAT_WAVE}} />
        </svg>
      {{else if this.isOrb}}
        <span class='foreman-speech-indicator-orb'></span>
      {{/if}}
    </div>
    <SwitchyardAnnouncer @machine={{@machine}} @messages={{this.labels}} />
  </template>
}

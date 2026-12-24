// <Foreman::TurnBar>: who holds the turn, stop, regenerate, edit, and the branch navigator. The
// state comes from the session machine; the branches come from the tree of turns (ADR 0003).
import Component from '@glimmer/component'
import { on } from '@ember/modifier'
import { Button, ButtonGroup } from '@ember-joinery/ember'
import { formatCost, formatTokens } from './format.ts'
import type { ChatSession, ChatTurn } from './session.ts'

export interface TurnBarSignature {
  Args: {
    session: ChatSession
  }
  Element: HTMLElement
}

interface BranchPoint {
  turn: ChatTurn
  ids: string[]
  index: number
}

function handoffText(session: ChatSession): string {
  const from = session.holder === null ? 'An agent' : session.nameOf(session.holder)
  const to = session.handoffTo === null ? 'another agent' : session.nameOf(session.handoffTo)
  return `${from} gives the turn to ${to}.`
}

/** The agent that holds the turn, and the agents that come after it. */
function agentText(session: ChatSession): string {
  const [first, ...next] = session.queue
  const holder = session.holder ?? first
  const text =
    holder === undefined ? 'An agent holds the turn.' : `${session.nameOf(holder)} holds the turn.`
  if (next.length === 0) return text
  return `${text} Next: ${next.map(id => session.nameOf(id)).join(', ')}.`
}

export default class TurnBar extends Component<TurnBarSignature> {
  /** The cost and the tokens of the session (`session.costUsd`, `session.usage`), or null. */
  get sessionCost(): string | null {
    const { costUsd, usage } = this.args.session
    if (costUsd === null && usage === null) return null
    const parts = [formatCost(costUsd ?? 0)]
    if (usage !== null) parts.push(formatTokens(usage))
    return `Session: ${parts.join(', ')}`
  }

  get holderText(): string {
    const { session } = this.args
    switch (session.state) {
      case 'paused':
        return 'The session is paused.'
      case 'closed':
        return 'The session is closed.'
      case 'handoff':
        return handoffText(session)
      case 'agentTurn':
        return agentText(session)
      default:
        return session.holder === null
          ? 'Nobody holds the turn.'
          : `${session.nameOf(session.holder)} holds the turn.`
    }
  }

  get busy(): boolean {
    return this.args.session.agentsHoldTurn
  }

  get cannotStop(): boolean {
    return !this.busy
  }

  /** The last agent turn of the path, when it is the last turn. */
  get lastAgentTurn(): ChatTurn | null {
    const last = this.args.session.lastTurn
    return last?.author === 'agent' ? last : null
  }

  /** The last user turn of the path. */
  get lastUserTurn(): ChatTurn | null {
    return this.args.session.path.findLast(turn => turn.author === 'user') ?? null
  }

  get cannotRegenerate(): boolean {
    return this.busy || this.lastAgentTurn === null
  }

  get cannotEdit(): boolean {
    return this.busy || this.lastUserTurn === null
  }

  /** The last turn of the path that has other branches. */
  get branchPoint(): BranchPoint | null {
    const { session } = this.args
    for (const turn of [...session.path].reverse()) {
      const branch = session.branchOf(turn)
      if (branch !== null && branch.ids.length > 1) return { turn, ...branch }
    }
    return null
  }

  get branchLabel(): string {
    const point = this.branchPoint
    return point === null ? '' : `${point.index + 1} of ${point.ids.length}`
  }

  get isFirstBranch(): boolean {
    return (this.branchPoint?.index ?? 0) === 0
  }

  get isLastBranch(): boolean {
    const point = this.branchPoint
    return point === null || point.index === point.ids.length - 1
  }

  stop = (): void => {
    void this.args.session.stopAgents()
  }

  regenerate = (): void => {
    const turn = this.lastAgentTurn
    if (turn !== null) void this.args.session.regenerate(turn)
  }

  edit = (): void => {
    const turn = this.lastUserTurn
    if (turn !== null) this.args.session.edit(turn)
  }

  move(step: number): void {
    const point = this.branchPoint
    if (point === null) return
    const id = point.ids[point.index + step]
    const target = this.args.session.turns.find(turn => turn.id === id)
    if (target !== undefined) this.args.session.selectBranch(target)
  }

  previous = (): void => this.move(-1)
  next = (): void => this.move(1)

  <template>
    <section
      class='foreman-turn-bar'
      aria-label='Turn'
      data-state={{@session.state}}
      data-test-foreman-turn-bar
      ...attributes
    >
      <p class='foreman-turn-bar-holder' role='status' data-test-foreman-holder>
        {{this.holderText}}
      </p>
      {{#if this.sessionCost}}
        <p class='foreman-muted' data-test-foreman-session-cost>{{this.sessionCost}}</p>
      {{/if}}
      <div class='foreman-row'>
        <Button @variant='outline' @size='sm' disabled={{this.cannotStop}} {{on 'click' this.stop}}>
          Stop
        </Button>
        <Button
          @variant='outline'
          @size='sm'
          disabled={{this.cannotRegenerate}}
          {{on 'click' this.regenerate}}
        >Regenerate</Button>
        <Button @variant='outline' @size='sm' disabled={{this.cannotEdit}} {{on 'click' this.edit}}>
          Edit
        </Button>
        {{#if this.branchPoint}}
          <ButtonGroup aria-label='Branches'>
            <Button
              @variant='outline'
              @size='sm'
              aria-label='Previous branch'
              disabled={{this.isFirstBranch}}
              {{on 'click' this.previous}}
            >‹</Button>
            <span class='foreman-muted foreman-branch' data-test-foreman-branch>
              {{this.branchLabel}}
            </span>
            <Button
              @variant='outline'
              @size='sm'
              aria-label='Next branch'
              disabled={{this.isLastBranch}}
              {{on 'click' this.next}}
            >›</Button>
          </ButtonGroup>
        {{/if}}
      </div>
    </section>
  </template>
}

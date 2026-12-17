// The inspector machine (ADR 0061). It holds what the inspector panel shows: the list of the
// turns, one turn, the machines, or the events. It is a UI machine of this client, so it is
// not in @foreman-ts/machines, as the launcher machine (ADR 0038).
import { Machine, State, transition } from '@switchyard-ts/core'

export class InspectorStates extends State {
  declare private readonly brand: never
  /** The list of the turns, with the totals. */
  static Turns = InspectorStates.of('turns')
  /** One turn: its prompt, usage, timing and tool calls. */
  static Turn = InspectorStates.of('turn')
  /** The state of each machine of the session. */
  static Machines = InspectorStates.of('machines')
  /** The last session events. */
  static Events = InspectorStates.of('events')
}

/** The tabs of the inspector. The `turn` state is in the `turns` tab. */
export type InspectorTab = 'turns' | 'machines' | 'events'

export const INSPECTOR_TABS: readonly InspectorTab[] = ['turns', 'machines', 'events']

const ALL = [
  InspectorStates.Turns,
  InspectorStates.Turn,
  InspectorStates.Machines,
  InspectorStates.Events,
]

export class InspectorMachine extends Machine<InspectorStates> {
  /**
   * The id of the turn that shows, in the `turn` state. Each transition changes the state of
   * the machine, so a reader that reads `state` first reads this field again after a change.
   */
  turnId: string | null = null

  /** The turn that the `turn` state showed before `back`, or null. The list gives it the focus. */
  lastTurnId: string | null = null

  /** The tab of the current state. */
  get tab(): InspectorTab {
    if (this.matches(InspectorStates.Machines)) return 'machines'
    if (this.matches(InspectorStates.Events)) return 'events'
    return 'turns'
  }

  @transition({ from: [InspectorStates.Turns, InspectorStates.Turn], to: InspectorStates.Turn })
  selectTurn(id: string) {
    this.turnId = id
    this.lastTurnId = null
  }

  @transition({ from: InspectorStates.Turn, to: InspectorStates.Turns })
  back() {
    this.lastTurnId = this.turnId
    this.turnId = null
  }

  @transition({ from: ALL, to: InspectorStates.Turns })
  showTurns() {
    this.turnId = null
    this.lastTurnId = null
  }

  @transition({ from: ALL, to: InspectorStates.Machines })
  showMachines() {
    this.turnId = null
    this.lastTurnId = null
  }

  @transition({ from: ALL, to: InspectorStates.Events })
  showEvents() {
    this.turnId = null
    this.lastTurnId = null
  }

  /** Goes to the tab with this name. Another name does not change the state. */
  show(tab: string): void {
    switch (tab) {
      case 'turns':
        this.showTurns()
        return
      case 'machines':
        this.showMachines()
        return
      case 'events':
        this.showEvents()
        return
      default:
        return
    }
  }
}

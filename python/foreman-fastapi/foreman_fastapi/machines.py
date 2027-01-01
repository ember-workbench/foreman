"""The session, turn and tool-call machines of ADR 0003 (ADR 0130).

Each machine is a table of transitions: an event, the states that it starts from, the state
that it goes to, and an optional guard. The state of a machine is the `state` attribute of its
resource, so a machine restores from its resource. The same rules as @foreman-ts/machines.
"""

from typing import ClassVar


class InvalidTransition(Exception):
    """The machine cannot take the event in its current state."""


class _Machine:
    # {event: [(from_states, to_state or None, guard or None), ...]}. None keeps the state.
    TRANSITIONS: ClassVar = {}
    FINAL = ()

    def __init__(self, state):
        self.state = state

    @property
    def final(self):
        return self.state in self.FINAL

    def fire(self, event, *args):
        """Changes the state with `event`, or raises InvalidTransition."""
        for sources, target, guard in self.TRANSITIONS.get(event, []):
            if self.state in sources and (guard is None or guard(self)):
                getattr(self, "_" + event, lambda *_: None)(*args)
                self.state = target or self.state
                self._always()
                return self.state
        raise InvalidTransition(f"{type(self).__name__} cannot take {event} in the state {self.state}.")

    def _always(self):
        pass


_OPEN = ("idle", "userTurn", "agentTurn", "handoff", "paused")


class SessionMachine(_Machine):
    TRANSITIONS: ClassVar = {
        "claim": [(("idle",), "userTurn", None)],
        "release": [(("userTurn",), "idle", None)],
        "submit": [(("idle", "userTurn"), "agentTurn", None)],
        "handOff": [(("agentTurn",), "handoff", lambda m: m.mode in ("moderator", "handoff"))],
        "acceptHandoff": [(("handoff",), "agentTurn", None)],
        "agentDone": [
            (("agentTurn",), "agentTurn", lambda m: len(m.queue) > 1),
            (("agentTurn",), "idle", lambda m: len(m.queue) <= 1),
        ],
        "stop": [(("agentTurn", "handoff"), "idle", None)],
        "pause": [(("idle", "userTurn"), "paused", None)],
        "resume": [(("paused",), "idle", None)],
        "setMode": [(("idle",), None, None)],
        "close": [(_OPEN, "closed", None)],
    }
    FINAL = ("closed",)

    def __init__(self, state, mode="strict", holder=None, queue=(), handoff_to=None):
        super().__init__(state)
        self.mode = mode
        self.holder = holder
        self.queue = list(queue)
        self.handoff_to = handoff_to

    def _claim(self, holder):
        self.holder = holder

    def _release(self):
        self.holder = None

    def _submit(self, agents):
        self.queue = list(agents)
        self.holder = self.queue[0] if self.queue else None

    def _handOff(self, agent):
        self.handoff_to = agent

    def _acceptHandoff(self):
        if self.handoff_to is not None:
            self.queue = [self.handoff_to, *self.queue[1:]]
        self.holder, self.handoff_to = self.handoff_to, None

    def _agentDone(self):
        self.queue = self.queue[1:]
        self.holder = self.queue[0] if self.queue else None

    def _stop(self):
        self.queue, self.holder, self.handoff_to = [], None, None

    _close = _stop

    def _pause(self):
        self.holder = None

    def _setMode(self, mode):
        self.mode = mode


_ACTIVE = ("pending", "streaming", "awaitingTool", "awaitingHuman")


class TurnMachine(_Machine):
    TRANSITIONS: ClassVar = {
        "stream": [(("pending",), "streaming", None)],
        "requestTool": [(("streaming", "awaitingTool"), "awaitingTool", None)],
        "receiveToolResult": [(("awaitingTool",), None, None)],
        "requestHuman": [(("streaming", "awaitingTool"), "awaitingHuman", None)],
        "answerHuman": [(("awaitingHuman",), "awaitingTool", None)],
        "finish": [(("streaming",), "done", None)],
        "fail": [(_ACTIVE, "error", None)],
        "cancel": [(_ACTIVE, "cancelled", None)],
    }
    FINAL = ("done", "error", "cancelled")

    def __init__(self, state, pending_tools=(), human_kind=None):
        super().__init__(state)
        self.pending_tools = list(pending_tools)
        self.human_kind = human_kind
        self.error = None

    def _requestTool(self, tool_call):
        if tool_call not in self.pending_tools:
            self.pending_tools.append(tool_call)

    def _receiveToolResult(self, tool_call):
        self.pending_tools = [id for id in self.pending_tools if id != tool_call]

    def _requestHuman(self, kind):
        self.human_kind = kind

    def _answerHuman(self):
        self.human_kind = None

    def _fail(self, message):
        self.error = message
        self.pending_tools, self.human_kind = [], None

    def _cancel(self):
        self.pending_tools, self.human_kind = [], None

    def _always(self):
        # toolsDone: when the last tool call has its result, the model continues.
        if self.state == "awaitingTool" and not self.pending_tools:
            self.state = "streaming"


class ToolCallMachine(_Machine):
    TRANSITIONS: ClassVar = {
        "requestApproval": [(("proposed",), "awaitingApproval", None)],
        "approve": [(("awaitingApproval",), "running", None)],
        "deny": [(("proposed", "awaitingApproval"), "denied", None)],
        "run": [(("proposed",), "running", None)],
        "succeed": [(("running",), "succeeded", None)],
        "fail": [(("running",), "failed", None)],
        "cancel": [(("proposed", "awaitingApproval", "running"), "cancelled", None)],
    }
    FINAL = ("succeeded", "failed", "denied", "cancelled")

    def __init__(self, state):
        super().__init__(state)
        self.reason = None

    def _deny(self, reason=None):
        self.reason = reason

    def _fail(self, message):
        self.reason = message

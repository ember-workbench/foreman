"""The built-in agent runtime (ADR 0130).

It runs agent turns in the background with the loop of the model, the tools and the approvals.
Each change of state goes through the machines (machines.py): the runtime fires the event,
writes the new state to the resource, and sends the machine event to the room of the session.
The API uses it when the host gives no `run_turn` hook.
"""

import contextlib
import queue
import threading
import time
import uuid

from . import schema, telemetry
from .machines import SessionMachine, ToolCallMachine, TurnMachine
from .providers import ProviderError
from .resources import NO_USAGE

BUSY = ("agentTurn", "handoff")
DENIED = "The user denied the tool call."
RESTARTED = "The server restarted during the turn. Start a new turn to go on."
_MACHINES = {"session": SessionMachine, "turn": TurnMachine, "tool-call": ToolCallMachine}
_LIMITS = (
    ("maxSteps", "steps"),
    ("maxInputTokens", "inputTokens"),
    ("maxOutputTokens", "outputTokens"),
    ("maxCostUsd", "costUsd"),
)


class _Stopped(Exception):
    """The turn ended outside the run (a stop). The run writes nothing more."""


def _ref(type_, id):
    return {"data": {"type": type_, "id": id}}


def _related(record, name):
    data = (record["relationships"].get(name) or {}).get("data")
    return data.get("id") if isinstance(data, dict) else None


def budget_of(resources, session):
    budget_id = _related(session, "budget")
    return resources.get("budget", budget_id) if budget_id else None


def budget_spent(budget):
    """True when a limit of the budget is spent: steps, tokens or cost."""
    if budget is None:
        return False
    attributes, used = budget["attributes"], budget["attributes"]["used"]
    return any(attributes[limit] is not None and used[name] >= attributes[limit] for limit, name in _LIMITS)


# The fields that a machine adds to the record, by type.
_MACHINE_FIELDS = {
    "session": lambda machine: {"mode": machine.mode},
    "turn": lambda machine: {"humanKind": machine.human_kind},
    "tool-call": lambda machine: {} if machine.reason is None else {"error": machine.reason},
}


class Writer:
    """Fires machine events on records, writes the new state and sends the machine event."""

    def __init__(self, resources, bridge):
        self.resources = resources
        self.bridge = bridge

    def fire(self, record, event, *args, attributes=None, session_id=None, **context):
        """Fires a machine event on a session, turn or tool-call record and writes the new state.

        `context` gives the machine its context (as `mode` and `queue` of a session). Gives the
        record after the write.
        """
        machine = _MACHINES[record["type"]](record["attributes"]["state"], **context)
        machine.fire(event, *args)
        changes = {"state": machine.state, **(attributes or {}), **_MACHINE_FIELDS[record["type"]](machine)}
        updated = self.resources.patch(record["type"], record["id"], changes)
        if self.bridge is not None and session_id is not None:
            machine_name = record["type"]
            event_body = {"type": "machine", "machine": machine_name, "id": record["id"], "event": event, "args": list(args)}
            self.bridge.emit(session_id, event_body)
        return updated

    def cancel_calls(self, turn_id, session_id):
        """Cancels the tool calls of a turn that have not ended."""
        for call in self.resources.list("tool-call", {"turn": turn_id}):
            if not ToolCallMachine(call["attributes"]["state"]).final:
                self.fire(call, "cancel", session_id=session_id)

    def stop_session(self, session, session_id):
        """Stops a session that an agent turn or a handoff keeps busy."""
        if session is not None and session["attributes"]["state"] in BUSY:
            self.fire(session, "stop", session_id=session_id, mode=session["attributes"]["mode"])


def cancel_turn(resources, bridge, turn_id):
    """Stop: cancels a turn that has not ended and its tool calls, and the session goes idle."""
    writer = Writer(resources, bridge)
    turn = resources.find("turn", turn_id)
    if TurnMachine(turn["attributes"]["state"]).final:
        return turn
    session_id = _related(turn, "session")
    turn = writer.fire(turn, "cancel", attributes={"endedAt": resources.now()}, session_id=session_id)
    writer.cancel_calls(turn_id, session_id)
    writer.stop_session(resources.get("session", session_id), session_id)
    return turn


def _cost(prices, model, usage):
    price = prices.get(model)
    if not price:
        return 0
    cached = usage["cacheReadTokens"] + usage["cacheWriteTokens"]
    total = (
        (usage["inputTokens"] - cached) * price.get("input", 0)
        + usage["outputTokens"] * price.get("output", 0)
        + usage["cacheReadTokens"] * price.get("cacheRead", price.get("input", 0))
        + usage["cacheWriteTokens"] * price.get("cacheWrite", price.get("input", 0))
    )
    return total / 1_000_000


def _results_after(messages, index):
    """The tool results of the tool messages that start at `index`, by tool call, and the index after them."""
    results = {}
    while index < len(messages) and messages[index]["role"] == "tool":
        results.update({p["toolCall"]: p for p in messages[index]["parts"] if p["type"] == "tool-result"})
        index += 1
    return results, index


def _texts_of(message):
    return [part for part in message["parts"] if part["type"] == "text" and part["text"]]


def _add(usage, more):
    return {key: usage.get(key, 0) + more.get(key, 0) for key in NO_USAGE}


class _Run:
    """One run of the agents of a turn: the cancel signal, the approval waits and the timeout."""

    def __init__(self):
        self.cancel = threading.Event()
        self.waits = {}
        self.timed_out = False
        self.pending = []

    def stop(self, timed_out=False):
        self.timed_out = self.timed_out or timed_out
        self.cancel.set()
        for answers in list(self.waits.values()):
            answers.put(None)


class _Ctx:
    """The run, the turn and the session of one agent turn."""

    def __init__(self, run, turn_id, session_id):
        self.run = run
        self.turn_id = turn_id
        self.session_id = session_id


class Runtime:
    """Options:

    - `provider_for(agent, provider_record)` gives the provider of an agent.
    - `tools`: {name: callable(arguments)} for the tools with `execution: server`.
    - `webhooks`: a client with `call(url, payload)` for the tools with `execution: webhook`.
    - `prices`: {model: {"input", "output", "cacheRead", "cacheWrite"}} in USD for a million
      tokens.
    - `spawn(work)` runs `work` in the background. Default: a new thread.
    """

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(
        self,
        resources,
        bridge=None,
        provider_for=None,
        tools=None,
        webhooks=None,
        tracer=None,
        prices=None,
        spawn=None,
        max_steps=20,
        client_tool_timeout=300,
        on_error=None,
    ):
        self.resources = resources
        self.bridge = bridge
        self._writer = Writer(resources, bridge)
        self._provider_for = provider_for
        self._tools = tools or {}
        self._webhooks = webhooks
        self._tracer = tracer
        self._prices = prices or {}
        self._spawn = spawn
        self._max_steps = max_steps
        self._client_tool_timeout = client_tool_timeout
        self._on_error = on_error
        self.lock = threading.RLock()
        self._runs = {}
        self._approvals = {}
        self._threads = []

    # The API calls these.

    def start(self, turn, session_id, agents):
        """Runs the agents of a turn in order, in the background."""
        run = _Run()
        with self.lock:
            self._runs[turn["id"]] = run

        def work():
            self._run(run, turn, session_id, agents)

        if self._spawn:
            self._spawn(work)
            return
        thread = threading.Thread(target=work, daemon=True)
        with self.lock:
            self._threads = [t for t in self._threads if t.is_alive()] + [thread]
        thread.start()

    def stop(self, turn_id):
        """Sets the cancel signal of the run of a turn and wakes its approval waits."""
        with self.lock:
            run = self._runs.get(turn_id)
            if run is not None:
                run.stop()

    def resume(self, approval_id, approved, reason=None):
        """Wakes the tool call that waits for this approval."""
        with self.lock:
            answers = self._approvals.get(approval_id)
        if answers is not None:
            answers.put((approved, reason))
        else:
            self._resume_orphan(approval_id, approved, reason)

    def _resume_orphan(self, approval_id, approved, reason):
        """Resumes a tool call that no run of this process waits for, as after a restart (ADR
        0109, as ADR 0124 on the Node server). The call runs (or is denied), its result goes to
        the history, and the turn fails, because no run of the model goes on. The session goes
        idle."""
        found = self._orphan_of(approval_id)
        if found is None:
            return
        call, turn = found
        call_id, turn_id = call["id"], turn["id"]
        session_id, pending = _related(turn, "session"), [call_id]
        turn = self._writer.fire(turn, "answerHuman", session_id=session_id, pending_tools=pending)
        result, error = self._orphan_result(call, turn_id, session_id, approved, reason)
        self._message(turn_id, "tool", [{"type": "tool-result", "toolCall": call_id, "result": result, "error": error}])
        turn = self._writer.fire(turn, "receiveToolResult", call_id, session_id=session_id, pending_tools=pending)
        self._writer.fire(turn, "fail", RESTARTED, attributes={"endedAt": self.resources.now()}, session_id=session_id)
        self._writer.stop_session(self.resources.get("session", session_id), session_id)

    def _orphan_of(self, approval_id):
        """The (tool call, turn) that wait for an approval, or None when nothing waits."""
        approval = self.resources.get("approval", approval_id)
        call_id, turn_id = (_related(approval, "toolCall"), _related(approval, "turn")) if approval else (None, None)
        call = self.resources.get("tool-call", call_id) if call_id else None
        turn = self.resources.get("turn", turn_id) if turn_id else None
        if call is None or turn is None or TurnMachine(turn["attributes"]["state"]).final:
            return None
        if call["attributes"]["state"] != "awaitingApproval":
            return None
        return call, turn

    def _orphan_result(self, call, turn_id, session_id, approved, reason):
        """Runs or denies the call of an orphan approval. Gives (result, error)."""
        tool_id = _related(call, "tool")
        tool = self.resources.get("tool", tool_id) if tool_id else None
        error = reason or "The tool of the call does not exist."
        if not (approved and tool is not None):
            self._writer.fire(call, "deny", error, session_id=session_id)
            return None, error
        call = self._writer.fire(call, "approve", session_id=session_id)
        result, error = self._try_invoke(turn_id, session_id, call, tool)
        event, args = ("succeed", ()) if error is None else ("fail", (error,))
        self._writer.fire(call, event, *args, attributes={"result": result}, session_id=session_id)
        return result, error

    def _try_invoke(self, turn_id, session_id, call, tool):
        """Runs the tool of a stored call. Gives (result, error)."""
        use = {"name": call["attributes"]["name"], "arguments": call["attributes"]["arguments"]}
        try:
            return self._invoke(turn_id, session_id, call, tool, use), None
        except Exception as failure:  # The error of a tool goes to the history.
            return None, str(failure) or type(failure).__name__

    def wait(self, timeout=None):
        """Waits for the runs of this process to end. For tests and shutdown."""
        deadline = None if timeout is None else time.monotonic() + timeout
        for thread in list(self._threads):
            thread.join(None if deadline is None else max(0, deadline - time.monotonic()))

    def shutdown(self, timeout=5):
        """Stops each run and waits for it."""
        with self.lock:
            runs = list(self._runs.values())
        for run in runs:
            run.stop()
        self.wait(timeout)

    # The run.

    def _run(self, run, turn, session_id, agents):
        try:
            self._run_agents(run, turn, session_id, agents)
        except _Stopped:
            pass
        except Exception as error:  # A failure must not end the process, or leave the session busy.
            self._break(run, session_id, error)
        finally:
            with self.lock:
                for turn_id in [t for t, r in self._runs.items() if r is run]:
                    del self._runs[turn_id]

    def _report(self, error):
        if self._on_error:
            self._on_error(error)

    def _break(self, run, session_id, error):
        """A step outside the model failed (the provider, a stream or the store). The turns of the
        run fail with their open tool calls, and the session goes idle."""
        self._report(error)
        message = str(error) or type(error).__name__
        try:
            with self.lock:
                for turn_id in [t for t, r in self._runs.items() if r is run]:
                    self._fail_turn(turn_id, session_id, message)
                self._writer.stop_session(self.resources.get("session", session_id), session_id)
        except Exception as failure:  # The store is down: nothing more can go to it.
            self._report(failure)

    def _fail_turn(self, turn_id, session_id, message):
        turn = self.resources.get("turn", turn_id)
        if turn is None or TurnMachine(turn["attributes"]["state"]).final:
            return
        self._writer.cancel_calls(turn_id, session_id)
        self._writer.fire(turn, "fail", message, attributes={"endedAt": self.resources.now()}, session_id=session_id)

    def _run_agents(self, run, turn, session_id, agents):
        for index, agent_id in enumerate(agents):
            if index > 0:
                turn = self._next_turn(run, turn, session_id, agent_id)
            if not self._turn(run, turn["id"], session_id, agent_id):
                return
            self._write(run, None, lambda queue=agents[index:]: self._agent_done(session_id, queue))

    def _next_turn(self, run, turn, session_id, agent_id):
        """Makes the turn of the next agent. It is a child of the turn that was before."""
        relationships = {"session": _ref("session", session_id), "parent": _ref("turn", turn["id"])}
        data = {"attributes": {"author": "agent", "authorId": agent_id}, "relationships": relationships}
        turn = self._write(run, None, lambda: self.resources.insert("turn", data))
        with self.lock:
            self._runs[turn["id"]] = run
        return turn

    def _agent_done(self, session_id, queue):
        session = self.resources.find("session", session_id)
        mode = session["attributes"]["mode"]
        return self._writer.fire(session, "agentDone", session_id=session_id, mode=mode, queue=queue)

    def _write(self, run, turn_id, change, force=False):
        """Runs a change under the lock, when the run is not stopped and the turn has not ended."""
        with self.lock:
            if run.cancel.is_set() and not force:
                raise _Stopped()
            if turn_id is not None and TurnMachine(self.resources.find("turn", turn_id)["attributes"]["state"]).final:
                raise _Stopped()
            return change()

    def _fire(self, ctx, type_, id, event, *args, attributes=None):
        def change():
            record = self.resources.find(type_, id)
            context = {"pending_tools": ctx.run.pending} if type_ == "turn" else {}
            return self._writer.fire(record, event, *args, attributes=attributes, session_id=ctx.session_id, **context)

        return self._write(ctx.run, ctx.turn_id, change)

    def _end(self, ctx, message=None, force=False):
        """Ends a turn with `finish`, or with `fail` and a stop of the session. Gives True when
        the turn is done."""
        now = self.resources.now()
        if message is None:
            self._fire(ctx, "turn", ctx.turn_id, "finish", attributes={"endedAt": now})
            return True

        def change():
            turn = self.resources.find("turn", ctx.turn_id)
            self._writer.fire(turn, "fail", message, attributes={"endedAt": now}, session_id=ctx.session_id)
            self._writer.stop_session(self.resources.find("session", ctx.session_id), ctx.session_id)

        self._write(ctx.run, ctx.turn_id, change, force)
        return False

    def _turn(self, run, turn_id, session_id, agent_id):
        """Runs one agent turn in an `invoke_agent` span. Gives True when the turn is done."""
        agent = self.resources.find("agent", agent_id)
        attributes = agent["attributes"]
        names = telemetry.GEN_AI
        span_attributes = {
            names["operation_name"]: telemetry.INVOKE_AGENT,
            names["agent_name"]: attributes["name"],
            names["agent_id"]: agent_id,
            names["conversation_id"]: session_id,
            names["turn_id"]: turn_id,
        }
        if attributes.get("model"):
            span_attributes[names["request_model"]] = attributes["model"]
        name = f"{telemetry.INVOKE_AGENT} {attributes['name']}"
        with telemetry.span(self._tracer, name, "INTERNAL", span_attributes) as current:
            timer = self._start_timer(run, session_id)
            try:
                done = self._loop(run, turn_id, session_id, agent)
            except _Stopped:
                done = False
                self._end_timed_out(_Ctx(run, turn_id, session_id))
            finally:
                if timer:
                    timer.cancel()
            ended = self.resources.get("turn", turn_id)  # None when the session was deleted.
            if ended is not None:
                current.set_attribute(names["turn_state"], ended["attributes"]["state"])
            return done

    def _start_timer(self, run, session_id):
        """Starts the timer of the budget of the session. Gives None when the budget has no timeout."""
        budget = budget_of(self.resources, self.resources.find("session", session_id))
        timeout = budget["attributes"]["timeoutMs"] if budget else None
        if timeout is None:
            return None
        timer = threading.Timer(timeout / 1000, run.stop, kwargs={"timed_out": True})
        timer.daemon = True
        timer.start()
        return timer

    def _end_timed_out(self, ctx):
        if not ctx.run.timed_out:
            return
        with contextlib.suppress(_Stopped):
            self._end(ctx, "The turn ran longer than the budget allows.", force=True)

    def _loop(self, run, turn_id, session_id, agent):
        ctx = _Ctx(run, turn_id, session_id)
        self._fire(ctx, "turn", turn_id, "stream", attributes={"startedAt": self.resources.now()})
        provider_id = _related(agent, "provider")
        provider = self._provider_for(agent, self.resources.get("provider", provider_id) if provider_id else None)
        tools = self._tools_of(agent)
        request = {
            "model": agent["attributes"].get("model"),
            "system": agent["attributes"].get("instructions"),
            "messages": self._history(session_id, turn_id),
            "tools": [
                {
                    "name": tool["attributes"]["name"],
                    "description": tool["attributes"]["description"],
                    "inputSchema": tool["attributes"]["inputSchema"],
                }
                for tool in tools.values()
            ],
        }
        for _ in range(self._max_steps):
            done = self._cycle(ctx, provider, request, tools)
            if done is not None:
                return done
        return self._end(ctx, "The turn used its last step.")

    def _tools_of(self, agent):
        """The tool records of an agent, by name."""
        tools = {}
        for ref in (agent["relationships"].get("tools") or {}).get("data") or []:
            tool = self.resources.get("tool", ref["id"])
            if tool:
                tools[tool["attributes"]["name"]] = tool
        return tools

    def _cycle(self, ctx, provider, request, tools):
        """One call of the model and the tool calls that it makes. Gives None when the turn goes
        on, or True or False when the turn ends."""
        turn_id, session_id = ctx.turn_id, ctx.session_id
        if budget_spent(budget_of(self.resources, self.resources.find("session", session_id))):
            return self._end(ctx, "The budget of the session is spent.")
        try:
            parts, message_id = self._step(ctx, provider, request)
        except ProviderError as error:
            if error.code == "cancelled":
                raise _Stopped() from error
            return self._end(ctx, str(error))
        request["messages"].append({"role": "assistant", "parts": parts})
        calls = self._write(ctx.run, turn_id, lambda: self._assistant(turn_id, message_id, parts, tools))
        if not calls:
            return self._end(ctx)
        results = [self._tool(ctx, use, call, tools.get(use["name"])) for use, call in calls]
        request["messages"].append({"role": "user", "parts": results})
        # The model knows the ids of its tool uses; the stored message names the tool-call resources.
        stored = [{**part, "toolCall": call["id"]} for part, (_, call) in zip(results, calls, strict=True)]
        self._write(ctx.run, turn_id, lambda: self._message(turn_id, "tool", stored))
        return None

    def _history(self, session_id, turn_id):
        """The earlier messages of the session for the model (ADR 0113), as in the Ruby loop: the
        text, the signed thinking, and each tool call (a tool-use part) with its result. A call
        with no result (a stopped turn) and a result with no call are left out, because the
        model APIs refuse them. An assistant message with only thinking is left out too."""
        messages = self._stored_messages(session_id, turn_id)
        history, index = [], 0
        while index < len(messages):
            message = messages[index]
            index += 1
            texts = _texts_of(message)
            if message["role"] == "user" and texts:
                history.append({"role": "user", "parts": texts})
            if message["role"] != "assistant":
                continue
            results, index = _results_after(messages, index)
            history += self._assistant_history(message, texts, results)
        return history

    def _stored_messages(self, session_id, turn_id):
        """The attributes of the messages of the other turns of the session, in order."""
        return [
            message["attributes"]
            for turn in self.resources.list("turn", {"session": session_id})
            if turn["id"] != turn_id
            for message in self.resources.list("message", {"turn": turn["id"]})
        ]

    def _tool_uses(self, message, results):
        """The tool calls of a stored message that have a result, for the model."""
        calls = [
            self.resources.get("tool-call", part["toolCall"])
            for part in message["parts"]
            if part["type"] == "tool-call" and part["toolCall"] in results
        ]
        return [
            {
                "type": "tool-use",
                "id": call["id"],
                "name": call["attributes"]["name"],
                "arguments": call["attributes"]["arguments"],
            }
            for call in calls
            if call
        ]

    def _assistant_history(self, message, texts, results):
        """The messages of the model for one stored assistant message and the results after it."""
        uses = self._tool_uses(message, results)
        thinking = [part for part in message["parts"] if part["type"] == "thinking" and part.get("signature")]
        out = []
        if texts or uses:
            out.append({"role": "assistant", "parts": [*thinking, *texts, *uses]})
        if uses:
            out.append({"role": "user", "parts": [results[use["id"]] for use in uses]})
        return out

    def _message(self, turn_id, role, parts, id=None):
        data = {"attributes": {"role": role, "parts": parts}, "relationships": {"turn": _ref("turn", turn_id)}}
        if id:
            data["id"] = id
        return self.resources.insert("message", data)

    def _step(self, ctx, provider, request):
        """One model call in a `chat` span: the message, the usage and the token deltas. Gives
        the parts of the model."""
        run, turn_id, session_id = ctx.run, ctx.turn_id, ctx.session_id
        message_id = str(uuid.uuid4())
        names = telemetry.GEN_AI
        model = request["model"]
        span_attributes = {
            names["operation_name"]: telemetry.CHAT,
            names["provider_name"]: getattr(provider, "name", type(provider).__name__),
        }
        if model:
            span_attributes[names["request_model"]] = model

        texts = []

        def delta(text):
            if run.cancel.is_set():
                return
            texts.append(text)
            if self.bridge is not None:
                self.bridge.emit(session_id, {"type": "token.delta", "turn": turn_id, "message": message_id, "text": text})

        try:
            with telemetry.span(self._tracer, f"{telemetry.CHAT} {model}", "CLIENT", span_attributes) as current:
                answer = provider.chat(request, run.cancel, delta)
                usage = {**NO_USAGE, **answer["usage"]}
                for key, name in (("inputTokens", "input_tokens"), ("outputTokens", "output_tokens")):
                    current.set_attribute(names[name], usage[key])
            self._write(run, turn_id, lambda: self._spend(turn_id, session_id, model, usage))
        except Exception:
            self._keep_text(turn_id, message_id, "".join(texts))
            raise
        return answer["parts"], message_id

    def _keep_text(self, turn_id, message_id, text):
        """Keeps the text that the clients have of an answer that a stop or an error cut."""
        with self.lock:
            if text and self.resources.get("turn", turn_id) is not None:
                self._message(turn_id, "assistant", [{"type": "text", "text": text}], message_id)

    def _spend(self, turn_id, session_id, model, usage):
        cost = _cost(self._prices, model, usage)
        for type_, id in (("turn", turn_id), ("session", session_id)):
            attributes = self.resources.find(type_, id)["attributes"]
            self.resources.patch(type_, id, {"usage": _add(attributes["usage"], usage), "costUsd": attributes["costUsd"] + cost})
        budget = budget_of(self.resources, self.resources.find("session", session_id))
        if budget is not None:
            used = budget["attributes"]["used"]
            steps = {"costUsd": used["costUsd"] + cost, "steps": used["steps"] + 1}
            self.resources.patch("budget", budget["id"], {"used": {**_add(used, usage), **steps}})

    def _assistant(self, turn_id, message_id, parts, tools):
        """Writes the tool calls of the model and the assistant message that names them. Gives
        [(tool-use part, tool-call record)]."""
        calls, stored = [], []
        for part in parts:
            if part["type"] != "tool-use":
                stored.append(part)
                continue
            relationships = {"turn": _ref("turn", turn_id)}
            if part["name"] in tools:
                relationships["tool"] = _ref("tool", tools[part["name"]]["id"])
            data = {"attributes": {"name": part["name"], "arguments": part["arguments"]}, "relationships": relationships}
            call = self.resources.insert("tool-call", data)
            calls.append((part, call))
            stored.append({"type": "tool-call", "toolCall": call["id"]})
        self._message(turn_id, "assistant", stored, message_id)
        return calls

    def _tool(self, ctx, use, call, tool):
        """Runs one tool call of the model with the approval policy of its tool. Gives the
        tool-result part for the model."""
        self._fire(ctx, "turn", ctx.turn_id, "requestTool", call["id"])
        ctx.run.pending.append(call["id"])
        # The check comes before the approval, so nobody approves a call that cannot run.
        invalid = tool and schema.tool_arguments_problem(use["name"], tool["attributes"].get("inputSchema"), use["arguments"])
        if invalid:
            self._fire(ctx, "tool-call", call["id"], "run")
            self._fire(ctx, "tool-call", call["id"], "fail", invalid)
            result = {"type": "tool-result", "toolCall": use["id"], "result": None, "error": invalid}
        else:
            result = self._decide(ctx, use, call, tool)
        ctx.run.pending.remove(call["id"])
        self._fire(ctx, "turn", ctx.turn_id, "receiveToolResult", call["id"])
        return result

    def _decide(self, ctx, use, call, tool):
        """Asks for the approval that the policy of the tool needs, then runs or denies the call."""
        policy = tool["attributes"]["approval"] if tool else "deny"
        approved, reason = policy == "auto", None if tool else f"The agent has no tool {use['name']}."
        if policy == "ask":
            approved, reason = self._ask(ctx, call)
        if approved:
            self._fire(ctx, "tool-call", call["id"], "approve" if policy == "ask" else "run")
            return self._execute(ctx, call, tool, use)
        reason = reason or "The tool policy denies the call."
        self._fire(ctx, "tool-call", call["id"], "deny", reason)
        return {"type": "tool-result", "toolCall": use["id"], "result": None, "error": reason}

    def _ask(self, ctx, call):
        """Makes an approval, and waits for its answer or a stop. Gives (approved, reason)."""
        answers = queue.Queue()
        run = ctx.run

        def change():
            self._fire(ctx, "tool-call", call["id"], "requestApproval")
            approval = self.resources.insert(
                "approval",
                {
                    "attributes": {"kind": "approval", "prompt": f"Run the tool {call['attributes']['name']}?"},
                    "relationships": {"turn": _ref("turn", ctx.turn_id), "toolCall": _ref("tool-call", call["id"])},
                },
            )
            self._approvals[approval["id"]] = answers
            run.waits[approval["id"]] = answers
            self._fire(ctx, "turn", ctx.turn_id, "requestHuman", "approval")
            return approval

        approval = self._write(run, ctx.turn_id, change)
        answer = answers.get()
        with self.lock:
            self._approvals.pop(approval["id"], None)
            run.waits.pop(approval["id"], None)
        if answer is None:
            raise _Stopped()
        self._fire(ctx, "turn", ctx.turn_id, "answerHuman")
        approved, reason = answer
        return approved, reason or (None if approved else DENIED)

    def _execute(self, ctx, call, tool, use):
        """Runs a tool in an `execute_tool` span. An error of the tool goes back to the model."""
        names = telemetry.GEN_AI
        span_attributes = {
            names["operation_name"]: telemetry.EXECUTE_TOOL,
            names["tool_name"]: use["name"],
            names["tool_call_id"]: call["id"],
            names["tool_type"]: "function",
            "foreman.tool.execution": tool["attributes"]["execution"],
        }
        with telemetry.span(self._tracer, f"{telemetry.EXECUTE_TOOL} {use['name']}", "INTERNAL", span_attributes) as current:
            try:
                result, error = self._invoke(ctx.turn_id, ctx.session_id, call, tool, use), None
            except Exception as failure:  # The error of a tool goes back to the model.
                result, error = None, str(failure) or type(failure).__name__
                current.set_attribute(names["error_type"], type(failure).__name__)
        if error is None:
            self._fire(ctx, "tool-call", call["id"], "succeed", attributes={"result": result})
        else:
            self._fire(ctx, "tool-call", call["id"], "fail", error)
        return {"type": "tool-result", "toolCall": use["id"], "result": result, "error": error}

    def _invoke(self, turn_id, session_id, call, tool, use):
        execution = tool["attributes"]["execution"]
        request = {"toolCall": call["id"], "turn": turn_id, "name": use["name"], "arguments": use["arguments"]}
        if execution == "webhook":
            if self._webhooks is None:
                raise RuntimeError("This server has no webhook client.")
            # The body of the Node server: the client tool request, and the session.
            return self._webhooks.call(tool["attributes"]["webhookUrl"], {"session": session_id, **request})
        if execution == "client":
            answer = self.bridge.request_client_tool(session_id, request, timeout=self._client_tool_timeout)
            if not answer["ok"]:
                raise RuntimeError(answer["error"]["message"])
            return answer["result"]
        handler = self._tools.get(use["name"])
        if handler is None:
            raise RuntimeError(f"This server has no handler for the tool {use['name']}.")
        return handler(use["arguments"])

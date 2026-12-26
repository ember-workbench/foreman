"""The bridge between the session events and Dovetail (ADR 0010, ADR 0026).

The room of a session is `session:<id>`. A server event is a `foreman-event` resource in the
store feed of the room. A client sends a `tool.result` as a Dovetail write of the same resource
type. The bridge checks each event with parse_event, the trust boundary. The same rules as the
DovetailBridge of @foreman-ts/server and the foreman-harness gem.
"""

import queue
import threading
from datetime import datetime, timezone

from . import protocol
from .events import parse_event
from .resources import _iso

EVENT_TYPE = "foreman-event"
SESSION_TYPES = ["session", "turn", "message", "tool-call", "approval"]


def session_room(session_id):
    return f"session:{session_id}"


def session_of_room(room):
    """The session id of a room, or None for a room that is not a session room."""
    if isinstance(room, str) and room.startswith("session:") and len(room) > len("session:"):
        return room[len("session:") :]
    return None


def _reject(status, title):
    return {"ok": False, "status": status, "errors": [{"status": str(status), "title": title}]}


def _event_document(event, id):
    return {"data": {"type": EVENT_TYPE, "id": id, "attributes": {"event": event}}}


def _event_attributes(data):
    """The attributes of an event resource, or None for other data."""
    if isinstance(data, dict) and data.get("type") == EVENT_TYPE and isinstance(data.get("attributes"), dict):
        return data["attributes"]
    return None


def _related(record, name):
    data = ((record.get("relationships") or {}).get(name) or {}).get("data")
    return data.get("id") if isinstance(data, dict) else None


def _identifier(item):
    if isinstance(item, dict) and isinstance(item.get("type"), str) and isinstance(item.get("id"), str):
        return {"type": item["type"], "id": item["id"]}
    return None


def _relationships_of(relationships):
    """The relationships of a resource, in the Dovetail form: only the `data` of each one."""
    out = {}
    for name, relationship in relationships.items():
        if not isinstance(relationship, dict):
            continue
        data = relationship.get("data")
        if isinstance(data, list):
            out[name] = {"data": [ref for ref in map(_identifier, data) if ref]}
        else:
            out[name] = {"data": None if data is None else _identifier(data)}
    return out


class Bridge:
    """`authorize(principal, action, resource)` is the hook of the API: the bridge calls it with
    the action "join" or "send" and the session. `fallback_authorize(user, room, action)` and
    `fallback_write(write)` get the rooms that are not session rooms, for a host that has its
    own Dovetail rooms. Set `server` to the DovetailServer."""

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(self, resources, authorize=None, server=None, clock=None, fallback_authorize=None, fallback_write=None):
        self.resources = resources
        self.server = server
        self._authorize = authorize or (lambda *_: True)
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._fallback_authorize = fallback_authorize
        self._fallback_write = fallback_write
        self._seq = {}
        self._pending = {}
        self._listeners = []
        self._lock = threading.Lock()

    def dovetail_hooks(self):
        """The hooks of the Dovetail server: `authorize` and `handle_write`."""
        return {"authorize": self.authorize_room, "handle_write": self.handle_write}

    def on_event(self, listener):
        """Calls `listener` with each event that the bridge sends or gets."""
        self._listeners.append(listener)

    def authorize_room(self, user, room, action):
        """The Dovetail `authorize` hook. A client joins only the room of a session that exists."""
        session_id = session_of_room(room)
        if session_id is None:
            return bool(self._fallback_authorize(user, room, action)) if self._fallback_authorize else False
        if user is None or self.resources.get("session", session_id) is None:
            return False
        resource = {"type": "session", "id": session_id}
        return bool(self._authorize(user, "join" if action == "join" else "send", resource))

    def emit(self, session_id, body):
        """Sends a server event to the room of a session.

        `body` is the event with no `v`, `session`, `seq` and `at`. Gives the full event.
        """
        with self._lock:
            seq = self._seq.get(session_id, 0)
            envelope = {"v": protocol.PROTOCOL_VERSION, "session": session_id, "seq": seq, "at": _iso(self._clock())}
            parsed = parse_event({**body, **envelope}, sender="server")
            if not parsed["ok"]:
                error = parsed["error"]
                raise ValueError(f"bridge: the server made an event that is not valid: {error['path']} {error['message']}")
            self._seq[session_id] = seq + 1
        event = parsed["event"]
        self.server.publish(session_room(session_id), _event_document(event, f"{session_id}:{seq}"))
        for listener in self._listeners:
            listener(event)
        return event

    def publish_record(self, session_id, record):
        """Sends a changed resource of a session to the store feed of its room."""
        data = {
            "type": record["type"],
            "id": record["id"],
            "attributes": record["attributes"],
            "relationships": _relationships_of(record.get("relationships") or {}),
        }
        self.server.publish(session_room(session_id), {"data": data})

    def remove_record(self, session_id, type_, id):
        """Sends the delete of a resource of a session to its room."""
        self.server.remove(session_room(session_id), {"type": type_, "id": id})

    def track(self, resources):
        """Sends each change of the session resources to the room of their session."""

        def changed(change):
            if change["type"] not in SESSION_TYPES:
                return
            record = change["record"]
            session_id = self._session_of(record)
            if session_id is None:
                return
            if change["op"] == "delete":
                self.remove_record(session_id, record["type"], record["id"])
            else:
                self.publish_record(session_id, record)

        resources.on_change(changed)

    def request_client_tool(self, session_id, call, timeout):
        """Asks the clients of a session to run a tool (a `tool.call` event), and waits for the
        first `tool.result`. The wait ends with an error after `timeout` seconds."""
        answers = queue.Queue(maxsize=1)
        with self._lock:
            self._pending[call["toolCall"]] = {"session": session_id, "answers": answers}
        try:
            self.emit(session_id, {"type": "tool.call", **call})
            return answers.get(timeout=timeout)
        except queue.Empty:
            return {"ok": False, "error": {"message": "No client ran the tool in time.", "code": "timeout"}}
        finally:
            with self._lock:
                self._pending.pop(call["toolCall"], None)

    def pending_tool_calls(self):
        """The number of client tool calls that wait for a result."""
        with self._lock:
            return len(self._pending)

    def handle_write(self, write):
        """The Dovetail `handle_write` hook. A session room takes only the tool.result events of
        its session, for a tool call that waits."""
        session_id = session_of_room(write["room"])
        if session_id is None:
            return self._fallback_write(write) if self._fallback_write else _reject(422, "This room takes no writes.")
        event, rejection = self._result_event(write["op"], session_id)
        if rejection is not None:
            return rejection
        pending = self._take_pending(event["toolCall"], session_id)
        if pending is None:
            return _reject(409, "No tool call of this session waits for this result.")
        for listener in self._listeners:
            listener(event)
        answer = {"ok": True, "result": event["result"]} if event["ok"] else {"ok": False, "error": event["error"]}
        pending["answers"].put(answer)
        return {"ok": True, "document": _event_document(event, f"{session_id}:result:{event['toolCall']}")}

    def _take_pending(self, tool_call, session_id):
        """Takes the call of this session that waits for a result, so only one result counts."""
        with self._lock:
            pending = self._pending.get(tool_call)
            if pending is None or pending["session"] != session_id:
                return None
            del self._pending[tool_call]
            return pending

    @staticmethod
    def _result_event(op, session_id):
        """The tool.result event of a write to a session room, and None. Or None, and the rejection."""
        if op.get("op") != "upsert":
            return None, _reject(422, "A session room takes only events.")
        attributes = _event_attributes(op["document"]["data"])
        if attributes is None:
            return None, _reject(422, f"A write must be one {EVENT_TYPE} resource.")
        parsed = parse_event(attributes.get("event"), sender="client")
        if not parsed["ok"]:
            return None, _reject(422, f"The event is not valid: {parsed['error']['path']} {parsed['error']['message']}")
        event = parsed["event"]
        if event["type"] != "tool.result" or event["session"] != session_id:
            return None, _reject(422, "The event must be a tool.result of the session of the room.")
        return event, None

    def _session_of(self, record):
        """The session of a session, turn, message, tool-call or approval record."""
        if record["type"] == "session":
            return record["id"]
        if record["type"] == "turn":
            return _related(record, "session")
        turn_id = _related(record, "turn")
        turn = self.resources.get("turn", turn_id) if turn_id else None
        return _related(turn, "session") if turn else None

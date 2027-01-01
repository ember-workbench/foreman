"""A small Dovetail server for FastAPI (ADR 0053).

Dovetail has no Python package. This module has the server side of the Dovetail wire protocol
(version 1) that Foreman needs: hello and welcome, ping, rooms with the authorize hook, the
store feed with cursors and `since`, writes with ack and reject, the doc relay and awareness.
It follows the rules of the Dovetail Ruby gem, also for the notifications: `notify` stores a
notification and sends it to the per-user room, and a write to the own per-user room changes
only `readAt`, `seenAt` and `archivedAt`. A broker (MemoryBroker, PostgresBroker) sends the
feeds and the relays of a room to the servers of the other processes. The routes carry the
frames over SSE and WebSocket, and give the notifications over HTTP.
"""

import asyncio
import copy
import json
import re
import threading
import time
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Request, WebSocket
from fastapi import Response as HttpResponse
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketDisconnect

PROTOCOL_VERSION = 1
SUPPORTED_VERSIONS = [PROTOCOL_VERSION]
CLIENT_TYPES = ["hello", "join", "leave", "write", "ping", "doc-update", "doc-sync", "awareness"]
DEFAULT_LIMITS = {"max_message_bytes": 1024 * 1024, "max_name_length": 256, "max_ops": 1000, "max_depth": 32}
USER_ROOM_PREFIX = "user:"
BASE64 = re.compile(r"\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\Z")
# A comment line keeps an idle SSE stream open through proxies.
HEARTBEAT_SECONDS = 15
NOTIFICATION_TYPE = "notification"
NOTIFICATION_FILTERS = {
    "all": lambda n: n["attributes"]["archivedAt"] is None,
    "unread": lambda n: n["attributes"]["archivedAt"] is None and n["attributes"]["readAt"] is None,
    "archived": lambda n: n["attributes"]["archivedAt"] is not None,
}
NOTIFICATION_TIMES = ("readAt", "seenAt", "archivedAt")


class MemoryNotificationStore:
    """The notifications of each user, in memory. The same interface as the store of the
    Dovetail Ruby gem: add, get, list, update, mark_all_read and unread_count."""

    def __init__(self):
        self._users = {}
        self._lock = threading.Lock()

    def add(self, user_id, notification):
        with self._lock:
            self._users.setdefault(user_id, []).append(copy.deepcopy(notification))

    def _find(self, user_id, id):
        return next((n for n in self._users.get(user_id, []) if n["id"] == id), None)

    def get(self, user_id, id):
        with self._lock:
            return copy.deepcopy(self._find(user_id, id))

    def list(self, user_id, filter="all", before=None, limit=20):
        """A page, the newest first: {"data", "next"}. `next` is the `before` of the older page."""
        limit = min(100, max(1, int(limit)))
        with self._lock:
            items = [n for n in reversed(self._users.get(user_id, [])) if NOTIFICATION_FILTERS[filter](n)]
            if before is not None:
                at = next((i for i, n in enumerate(items) if n["id"] == before), None)
                items = [] if at is None else items[at + 1 :]
            data = copy.deepcopy(items[:limit])
            return {"data": data, "next": data[-1]["id"] if len(items) > limit else None}

    def update(self, user_id, id, changes):
        """Changes the times of a notification. None when the user has no such notification."""
        with self._lock:
            found = self._find(user_id, id)
            if found is None:
                return None
            found["attributes"].update({k: v for k, v in changes.items() if k in NOTIFICATION_TIMES})
            return copy.deepcopy(found)

    def mark_all_read(self, user_id, at):
        with self._lock:
            changed = [n for n in self._users.get(user_id, []) if NOTIFICATION_FILTERS["unread"](n)]
            for notification in changed:
                notification["attributes"]["readAt"] = at
            return copy.deepcopy(changed)

    def unread_count(self, user_id):
        with self._lock:
            return len([n for n in self._users.get(user_id, []) if NOTIFICATION_FILTERS["unread"](n)])


class MemoryBroker:
    """A broker in one process, for tests: each server on it gets the messages of the others."""

    def __init__(self):
        self._subscribers = []

    def subscribe(self, callback):
        self._subscribers.append(callback)

    def publish(self, payload):
        for callback in list(self._subscribers):
            callback(payload)

    def close(self):
        pass


class PostgresBroker:
    """A broker on Postgres `LISTEN` and `NOTIFY`, for servers in more than one process.

    `connect()` gives a new connection with the API of psycopg 3 in autocommit mode, as
    `lambda: psycopg.connect(url, autocommit=True)`. The broker does not import psycopg.

    shortcut: Postgres refuses a NOTIFY payload of 8000 bytes or more, so a large feed does not
    reach the other processes; send large documents by reference when a host needs them.

    An error of Postgres goes to `on_error`: the clients of this process still get the message.
    The broker makes a new connection after an error.
    """

    def __init__(self, connect, channel="foreman_dovetail", poll_seconds=1.0, on_error=None):
        self._connect = connect
        self._channel = channel
        self._poll = poll_seconds
        self._on_error = on_error
        self._sender = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._threads = []

    def _report(self, error):
        if self._on_error:
            self._on_error(error)

    def _listener(self):
        listener = self._connect()
        listener.execute(f'LISTEN "{self._channel}"')
        return listener

    def _listen(self, listener, callback):
        """Gives each message to the callback until `close`. It connects again after an error."""
        while not self._stop.is_set():
            try:
                listener = listener or self._listener()
                for notify in listener.notifies(timeout=self._poll):
                    self._receive(notify, callback)
            except Exception as error:
                self._report(error)
                self._drop(listener)
                listener = None
                self._stop.wait(self._poll)
        self._drop(listener)

    def _receive(self, notify, callback):
        try:
            callback(json.loads(notify.payload))
        except Exception as error:  # One bad message must not stop the listener.
            self._report(error)

    def _drop(self, connection):
        try:
            if connection is not None:
                connection.close()
        except Exception as error:
            self._report(error)

    def subscribe(self, callback):
        listener = self._listener()

        thread = threading.Thread(target=self._listen, args=(listener, callback), daemon=True)
        self._threads.append(thread)
        thread.start()

    def publish(self, payload):
        text = json.dumps(payload, separators=(",", ":"))
        with self._lock:
            try:
                if self._sender is None:
                    self._sender = self._connect()
                self._sender.execute("SELECT pg_notify(%s, %s)", (self._channel, text))
            except Exception as error:  # Postgres must not stop the turn that made the message.
                sender, self._sender = self._sender, None
                self._drop(sender)
                self._report(error)

    def close(self):
        self._stop.set()
        for thread in self._threads:
            thread.join(self._poll * 2 + 1)
        with self._lock:
            if self._sender is not None:
                self._sender.close()
                self._sender = None


class _Failure(Exception):
    def __init__(self, path, message, code="invalid-message"):
        super().__init__(message)
        self.path = path
        self.message = message
        self.code = code


def _no_constant(name):
    raise ValueError(f"{name} is not JSON")


class _Checker:
    def __init__(self, limits):
        self.limits = limits

    def fail(self, path, message, code="invalid-message"):
        raise _Failure(path, message, code)

    @staticmethod
    def join(path, key):
        if isinstance(key, int):
            return f"{path}[{key}]"
        return f"{path}.{key}" if path else key

    def text(self, text):
        if len(text.encode("utf-8")) > self.limits["max_message_bytes"]:
            self.fail("", f"is larger than {self.limits['max_message_bytes']} bytes", "too-large")
        try:
            return json.loads(text, parse_constant=_no_constant)
        except RecursionError:
            self.fail("", f"is nested deeper than {self.limits['max_depth']}", "too-large")
        except ValueError:
            self.fail("", "is not JSON")

    def object(self, value, path):
        if not isinstance(value, dict):
            self.fail(path, "must be an object")
        return value

    def string(self, value, path):
        if not isinstance(value, str):
            self.fail(path, "must be a string")
        return value

    def name(self, value, path):
        text = self.string(value, path)
        if not text:
            self.fail(path, "must not be empty")
        if len(text) > self.limits["max_name_length"]:
            self.fail(path, f"is longer than {self.limits['max_name_length']}", "too-large")
        return text

    def optional_name(self, record, key, path):
        if key in record:
            self.name(record[key], self.join(path, key))

    def array(self, value, path):
        if not isinstance(value, list):
            self.fail(path, "must be an array")
        return value

    def json(self, value, path, depth=0):
        """Any JSON value, within `max_depth`."""
        if isinstance(value, float) and value != value:
            self.fail(path, "must be a finite number")
        if isinstance(value, (list, dict)):
            if depth >= self.limits["max_depth"]:
                self.fail(path, f"is nested deeper than {self.limits['max_depth']}", "too-large")
            items = enumerate(value) if isinstance(value, list) else value.items()
            for key, item in items:
                self.json(item, self.join(path, key), depth + 1)

    def json_object(self, value, path):
        self.object(value, path)
        self.json(value, path)

    def identifier(self, value, path):
        ref = self.object(value, path)
        self.name(ref.get("type"), self.join(path, "type"))
        self.name(ref.get("id"), self.join(path, "id"))

    def resource(self, value, path):
        resource = self.object(value, path)
        self.name(resource.get("type"), self.join(path, "type"))
        self.name(resource.get("id"), self.join(path, "id"))
        for key in ("attributes", "links", "meta"):
            if key in resource:
                self.json_object(resource[key], self.join(path, key))
        if "relationships" in resource:
            at_all = self.join(path, "relationships")
            for key, relationship in self.object(resource["relationships"], at_all).items():
                self.relationship(relationship, self.join(at_all, key))

    def relationship(self, value, path):
        self.one_or_many(self.object(value, path).get("data"), self.join(path, "data"), self.identifier)
        self.json(value, path)

    def one_or_many(self, value, path, check):
        """Checks each item of a list, or one value. None is no value."""
        if isinstance(value, list):
            for index, item in enumerate(value):
                check(item, self.join(path, index))
        elif value is not None:
            check(value, path)

    def document(self, value, path):
        document = self.object(value, path)
        if "data" not in document:
            self.fail(self.join(path, "data"), "is required")
        self.one_or_many(document["data"], self.join(path, "data"), self.resource)
        if "included" in document:
            included = self.join(path, "included")
            self.one_or_many(self.array(document["included"], included), included, self.resource)
        if "meta" in document:
            self.json_object(document["meta"], self.join(path, "meta"))

    def store_op(self, value, path):
        op = self.object(value, path)
        if op.get("op") == "upsert":
            self.document(op.get("document"), self.join(path, "document"))
        elif op.get("op") == "delete":
            self.identifier(op.get("ref"), self.join(path, "ref"))
        else:
            self.fail(self.join(path, "op"), "must be 'upsert' or 'delete'")

    def base64(self, value, path):
        if not BASE64.match(self.string(value, path)):
            self.fail(path, "must be base64")

    def message(self, m):
        kind = m.get("type")
        if kind == "hello":
            self.hello_message(m)
        elif kind == "ping":
            self.name(m.get("id"), "id")
        elif kind in ("join", "leave", "write"):
            self.room_message(m, kind)
        elif kind in ("doc-update", "doc-sync"):
            self.doc_message(m, kind)
        else:
            self.name(m.get("room"), "room")
            self.optional_name(m, "clientId", "")
            if m.get("state") is not None:
                self.json_object(m["state"], "state")

    def hello_message(self, m):
        for index, version in enumerate(self.array(m.get("versions"), "versions")):
            if not (isinstance(version, int) and not isinstance(version, bool)):
                self.fail(self.join("versions", index), "must be an integer")
        if "token" in m:
            self.string(m["token"], "token")
        if "client" in m:
            client = self.object(m["client"], "client")
            self.name(client.get("name"), "client.name")
            self.name(client.get("version"), "client.version")

    def room_message(self, m, kind):
        self.name(m.get("id"), "id")
        self.name(m.get("room"), "room")
        if kind == "join":
            self.optional_name(m, "since", "")
        if kind == "write":
            self.store_op(m.get("op"), "op")

    def doc_message(self, m, kind):
        self.name(m.get("room"), "room")
        self.name(m.get("doc"), "doc")
        if kind == "doc-update":
            self.base64(m.get("update"), "update")
            self.optional_name(m, "origin", "")
        elif m.get("step") == 1:
            self.base64(m.get("stateVector"), "stateVector")
        elif m.get("step") == 2:
            self.base64(m.get("update"), "update")
        else:
            self.fail("step", "must be 1 or 2")

    def feed(self, ops):
        if len(ops) > self.limits["max_ops"]:
            self.fail("ops", f"has more than {self.limits['max_ops']} ops", "too-large")
        for index, op in enumerate(ops):
            self.store_op(op, self.join("ops", index))


def parse_message(text, limits=None):
    """The trust boundary: checks a frame from a client.

    Gives {"ok": True, "message": ...} or {"ok": False, "error": {"code", "path", "message"}}.
    """
    checker = _Checker({**DEFAULT_LIMITS, **(limits or {})})
    try:
        message = checker.object(checker.text(text), "")
        if message.get("type") not in CLIENT_TYPES:
            checker.fail("type", "is not a client message type")
        checker.message(message)
        return {"ok": True, "message": message}
    except _Failure as failure:
        where = failure.path or "the message"
        return {
            "ok": False,
            "error": {"code": failure.code, "path": failure.path, "message": f"{where} {failure.message}"},
        }


def _user_id(user):
    if user is None:
        return None
    value = user.get("id") if isinstance(user, dict) else getattr(user, "id", None)
    return None if value is None else str(value)


def _is_user_room(room):
    return room.startswith(USER_ROOM_PREFIX) and len(room) > len(USER_ROOM_PREFIX)


class _Refusal(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class Connection:
    """The server end of one connection. The sink is the wire: it has `send_text(text)` and
    `close(code, reason)`."""

    def __init__(self, server, sink):
        self.server = server
        self.sink = sink
        self.id = f"s-{uuid.uuid4()}"
        self.rooms = set()
        self.user = None
        self.version = None
        self.open = True
        self._lock = threading.Lock()

    def receive(self, text):
        """Gives one frame from the wire. The frames of one connection run one at a time."""
        with self._lock:
            if self.open:
                self.server._handle(self, text)

    def closed(self):
        """Tells the connection that the wire closed."""
        if not self.open:
            return
        self.open = False
        self.server._drop(self)

    def send(self, message):
        if self.open:
            self.sink.send_text(json.dumps(message, separators=(",", ":"), ensure_ascii=False))

    def close(self, code, reason):
        self.sink.close(code, reason)
        self.closed()


class DovetailServer:
    """The Dovetail server: connections, rooms, the store feed, the doc relay and awareness.

    - `authenticate(token)` gives the user of a token, or None. Without it, each user is None.
    - `authorize(user, room, action)` gives True to allow. The action is "join" or "write".
    - `handle_write(write)` gets {"user", "session", "room", "op"} and gives {"ok": True} (with
      an optional "document") or {"ok": False, "status", "errors"}.
    - `notifications`: the notification store (default: memory).
    - `broker`: sends the feeds and the relays to the servers of other processes (default:
      none, one process).
    """

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(
        self,
        authenticate=None,
        authorize=None,
        handle_write=None,
        limits=None,
        history=1000,
        awareness_timeout=30,
        clock=time.monotonic,
        on_error=None,
        notifications=None,
        broker=None,
        wall_clock=None,
    ):
        self._authenticate = authenticate
        self._authorize = authorize
        self._handle_write = handle_write
        self.limits = {**DEFAULT_LIMITS, "max_rooms": 100, **(limits or {})}
        self._history = history
        self._awareness_timeout = awareness_timeout
        self._clock = clock
        self._on_error = on_error
        self._rooms = {}
        self._feeds = {}
        self._docs = {}
        self._awareness = {}
        self._connections = {}
        self._lock = threading.RLock()
        self.notifications = notifications if notifications is not None else MemoryNotificationStore()
        self._wall_clock = wall_clock or (lambda: datetime.now(UTC))
        self._id = str(uuid.uuid4())
        self._broker = broker
        if broker is not None:
            broker.subscribe(self._from_broker)

    def connect(self, sink):
        """Serves one connection."""
        connection = Connection(self, sink)
        with self._lock:
            self._connections[connection.id] = connection
        return connection

    def authenticate(self, token):
        if self._authenticate is None:
            return None
        try:
            return self._authenticate(token)
        except Exception as error:  # A hook that fails refuses the token.
            if self._on_error:
                self._on_error(error)
            return None

    def publish(self, room, document):
        """Sends a JSON:API document to the store feed of a room. Gives the cursor after it."""
        return self._feed(room, [{"op": "upsert", "document": document}])

    def remove(self, room, ref):
        """Sends the delete of one record to the store feed of a room. Gives the cursor after it."""
        return self._feed(room, [{"op": "delete", "ref": ref}])

    def close(self):
        """Closes each connection and the broker."""
        with self._lock:
            connections = list(self._connections.values())
        for connection in connections:
            connection.close(1001, "the server closed")
        if self._broker is not None:
            self._broker.close()

    # The notifications (Dovetail ADR 0009 and ADR 0012).

    def _now(self):
        moment = self._wall_clock().astimezone(UTC)
        return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def notify(self, user_id, verb, actor, target, id=None, attributes=None):
        """Makes a notification for a user, stores it and sends it to the per-user room."""
        times = {"verb": verb, "createdAt": self._now(), "readAt": None, "seenAt": None, "archivedAt": None}
        notification = {
            "type": NOTIFICATION_TYPE,
            "id": id or str(uuid.uuid4()),
            "attributes": {**(attributes or {}), **times},
            "relationships": {"actor": {"data": actor}, "target": {"data": target}},
        }
        self.notifications.add(str(user_id), notification)
        self.publish(USER_ROOM_PREFIX + str(user_id), {"data": notification})
        return notification

    def _change(self, user_id, id, changes):
        changed = self.notifications.update(str(user_id), id, changes)
        if changed is not None:
            self.publish(USER_ROOM_PREFIX + str(user_id), {"data": changed})
        return changed

    def mark_read(self, user_id, id):
        return self._change(user_id, id, {"readAt": self._now()})

    def archive(self, user_id, id):
        return self._change(user_id, id, {"archivedAt": self._now()})

    def mark_all_read(self, user_id):
        """Marks each unread notification as read. Gives the count that changed."""
        changed = self.notifications.mark_all_read(str(user_id), self._now())
        ops = [{"op": "upsert", "document": {"data": n}} for n in changed]
        for start in range(0, len(ops), self.limits["max_ops"]):
            self._feed(USER_ROOM_PREFIX + str(user_id), ops[start : start + self.limits["max_ops"]])
        return len(changed)

    # The broker.

    def _from_broker(self, payload):
        if payload.get("origin") == self._id:
            return
        message = payload["message"]
        if message["type"] == "feed":
            self._feed(message["room"], message["ops"], broadcast=False)
        else:
            self._deliver(message["room"], message, payload.get("except"), broadcast=False)

    def sweep_awareness(self):
        """Removes each awareness state that is older than the timeout. Call it from time to time."""
        limit = self._clock() - self._awareness_timeout
        with self._lock:
            stale = [(room, cid) for room, states in self._awareness.items() for cid, (_, at) in states.items() if at < limit]
        for room, cid in stale:
            self._clear_awareness(cid, room)

    # The rules (Dovetail docs/protocol.md, "Server rules").

    def _deliver(self, room, message, except_id=None, broadcast=True):
        with self._lock:
            members = list(self._rooms.get(room, {}).values())
        for member in members:
            if member.id != except_id:
                member.send(message)
        if broadcast and self._broker is not None:
            self._broker.publish({"origin": self._id, "except": except_id, "message": message})

    def _feed(self, room, ops, except_id=None, broadcast=True):
        checker = _Checker(DEFAULT_LIMITS)
        try:
            checker.name(room, "room")
            checker.feed(ops)
        except _Failure as failure:
            raise ValueError(f"dovetail: {failure.path} {failure.message}") from failure
        with self._lock:
            feed = self._feeds.setdefault(room, {"seq": 0, "log": []})
            for op in ops:
                feed["seq"] += 1
                feed["log"].append((feed["seq"], op))
            del feed["log"][: max(0, len(feed["log"]) - self._history)]
            cursor = f"c{feed['seq']}"
        # Each process has its own cursors, so the broker carries the ops with no cursor.
        self._deliver(room, {"type": "feed", "room": room, "cursor": cursor, "ops": ops}, except_id, broadcast=False)
        if broadcast and self._broker is not None:
            self._broker.publish({"origin": self._id, "message": {"type": "feed", "room": room, "ops": ops}})
        return cursor

    def _handle(self, connection, text):
        result = parse_message(text, {k: self.limits[k] for k in DEFAULT_LIMITS})
        if not result["ok"]:
            error = result["error"]
            connection.send({"type": "error", "code": error["code"], "message": error["message"][:200]})
            return
        message = result["message"]
        try:
            self._dispatch(connection, message)
        except _Refusal as refusal:
            connection.send(self._error(message, refusal.code, refusal.message))
        except Exception as error:  # The client gets "internal" and never the text of the error.
            if self._on_error:
                self._on_error(error)
            connection.send(self._error(message, "internal", "Internal error."))

    @staticmethod
    def _error(message, code, text):
        error = {"type": "error", "code": code, "message": text}
        if "id" in message:
            error["ref"] = message["id"]
        return error

    def _drop(self, connection):
        for room in list(connection.rooms):
            self._leave(connection, room)
        with self._lock:
            self._connections.pop(connection.id, None)

    def _allowed(self, user, room, action):
        if _is_user_room(room) and (user is None or room != USER_ROOM_PREFIX + (_user_id(user) or "")):
            return False
        return self._authorize is None or bool(self._authorize(user, room, action))

    @staticmethod
    def _joined(connection, room):
        if room not in connection.rooms:
            raise _Refusal("not-joined", "Join the room first.")

    def _dispatch(self, connection, message):
        kind = message["type"]
        if kind == "hello":
            return self._hello(connection, message)
        if connection.version is None:
            raise _Refusal("invalid-message", "Send hello first.")
        if kind == "doc-update" or (kind == "doc-sync" and message["step"] == 2):
            kind = "doc-store"
        handler = getattr(self, "_on_" + kind.replace("-", "_"), self._on_awareness)
        handler(connection, message)
        return None

    @staticmethod
    def _on_ping(connection, message):
        connection.send({"type": "pong", "ref": message["id"]})

    def _on_join(self, connection, message):
        self._join(connection, message)

    def _on_leave(self, connection, message):
        self._leave(connection, message["room"])
        connection.send({"type": "ack", "ref": message["id"]})

    def _on_write(self, connection, message):
        self._write(connection, message)

    def _on_doc_store(self, connection, message):
        self._joined(connection, message["room"])
        self._store_update(connection, message["room"], message["doc"], message["update"])

    def _on_doc_sync(self, connection, message):
        self._joined(connection, message["room"])
        self._sync(connection, message["room"], message["doc"])

    def _on_awareness(self, connection, message):
        self._joined(connection, message["room"])
        self._set_awareness(connection, message["room"], message.get("state"))

    def _hello(self, connection, message):
        if connection.version is not None:
            raise _Refusal("invalid-message", "Send hello once.")
        common = [v for v in message["versions"] if v in SUPPORTED_VERSIONS]
        if not common:
            versions = ", ".join(str(v) for v in SUPPORTED_VERSIONS)
            connection.send(
                {"type": "error", "code": "unsupported-version", "message": f"This server speaks the versions {versions}."}
            )
            return connection.close(1002, "unsupported version")
        if not self._sign_in(connection, message.get("token")):
            connection.send({"type": "error", "code": "unauthorized", "message": "The token is not valid."})
            return connection.close(1008, "unauthorized")
        connection.version = max(common)
        self._welcome(connection)
        return None

    def _sign_in(self, connection, token):
        """Sets the user of a connection. Gives False when the server refuses the token."""
        if self._authenticate is None:
            return True
        user = self.authenticate(token)
        if user is None:
            return False
        connection.user = user
        return True

    @staticmethod
    def _welcome(connection):
        welcome = {"type": "welcome", "version": connection.version, "session": connection.id}
        if connection.user is not None:
            welcome["user"] = {"id": _user_id(connection.user)}
        connection.send(welcome)

    def _join(self, connection, message):
        room = message["room"]
        if room not in connection.rooms and len(connection.rooms) >= self.limits["max_rooms"]:
            raise _Refusal("rate-limited", f"A connection can join {self.limits['max_rooms']} rooms.")
        if not self._allowed(connection.user, room, "join"):
            raise _Refusal("forbidden", "You cannot join this room.")
        connection.rooms.add(room)
        with self._lock:
            self._rooms.setdefault(room, {})[connection.id] = connection
            feed = self._feeds.get(room, {"seq": 0, "log": []})
            cursor = f"c{feed['seq']}"
            entries = self._entries_since(feed, message.get("since"))
        connection.send({"type": "ack", "ref": message["id"], "cursor": cursor})
        self._replay(connection, room, entries)

    @staticmethod
    def _entries_since(feed, since):
        """The entries of a feed after a cursor. A client with no cursor gets none."""
        if not (isinstance(since, str) and re.fullmatch(r"c\d+", since)):
            return []
        return [entry for entry in feed["log"] if entry[0] > int(since[1:])]

    def _replay(self, connection, room, entries):
        step = self.limits["max_ops"]
        for start in range(0, len(entries), step):
            chunk = entries[start : start + step]
            connection.send({"type": "feed", "room": room, "cursor": f"c{chunk[-1][0]}", "ops": [op for _, op in chunk]})

    def _leave(self, connection, room):
        self._clear_awareness(connection.id, room)
        with self._lock:
            self._rooms.get(room, {}).pop(connection.id, None)
        connection.rooms.discard(room)

    def _write(self, connection, message):
        room = message["room"]
        self._joined(connection, room)
        if not self._allowed(connection.user, room, "write"):
            raise _Refusal("forbidden", "You cannot write to this room.")
        if _is_user_room(room):
            return self._notification_write(connection, message)
        write = {"user": connection.user, "session": connection.id, "room": room, "op": message["op"]}
        result = self._handle_write(write) if self._handle_write else {"ok": True}
        if not result.get("ok"):
            return connection.send(
                {"type": "reject", "ref": message["id"], "status": result["status"], "errors": result["errors"]}
            )
        document = result.get("document")
        op = {"op": "upsert", "document": document} if document else message["op"]
        ack = {"type": "ack", "ref": message["id"], "cursor": self._feed(room, [op], connection.id)}
        if document:
            ack["document"] = document
        connection.send(ack)
        return None

    def _notification_write(self, connection, message):
        """A write to the own per-user room changes the read, seen and archived times only."""
        op = message["op"]
        data = op["document"]["data"] if op["op"] == "upsert" else None
        if not (isinstance(data, dict) and data.get("type") == NOTIFICATION_TYPE):
            return self._reject(connection, message, 422, "A per-user room takes only notification upserts.")
        changes = {k: v for k, v in (data.get("attributes") or {}).items() if k in NOTIFICATION_TIMES}
        changed = self.notifications.update(_user_id(connection.user), data["id"], changes)
        if changed is None:
            return self._reject(connection, message, 404, "Not found")
        document = {"data": changed}
        cursor = self._feed(message["room"], [{"op": "upsert", "document": document}], connection.id)
        connection.send({"type": "ack", "ref": message["id"], "cursor": cursor, "document": document})
        return None

    @staticmethod
    def _reject(connection, message, status, title):
        connection.send(
            {"type": "reject", "ref": message["id"], "status": status, "errors": [{"status": str(status), "title": title}]}
        )

    def _store_update(self, connection, room, doc, update):
        with self._lock:
            self._docs.setdefault((room, doc), []).append(update)
        relay = {"type": "doc-update", "room": room, "doc": doc, "update": update, "origin": connection.id}
        self._deliver(room, relay, connection.id)

    def _sync(self, connection, room, doc):
        with self._lock:
            updates = list(self._docs.get((room, doc), [])) or [""]
        for update in updates:
            connection.send({"type": "doc-sync", "room": room, "doc": doc, "step": 2, "update": update})

    def _set_awareness(self, connection, room, state):
        if state is None:
            return self._clear_awareness(connection.id, room)
        with self._lock:
            self._awareness.setdefault(room, {})[connection.id] = (state, self._clock())
        self._deliver(room, {"type": "awareness", "room": room, "clientId": connection.id, "state": state}, connection.id)
        return None

    def _clear_awareness(self, connection_id, room):
        with self._lock:
            had = self._awareness.get(room, {}).pop(connection_id, None)
        if had is not None:
            cleared = {"type": "awareness", "room": room, "clientId": connection_id, "state": None}
            self._deliver(room, cleared, connection_id)


class _QueueSink:
    """A sink that puts each frame on an asyncio queue of the loop of the route. The server can
    call it from any thread."""

    def __init__(self, loop):
        self.loop = loop
        self.queue = asyncio.Queue()

    def send_text(self, text):
        self.loop.call_soon_threadsafe(self.queue.put_nowait, text)

    def close(self, code, reason):
        self.loop.call_soon_threadsafe(self.queue.put_nowait, (code, reason))


def _answer(status, body):
    return HttpResponse(json.dumps(body), status_code=status, media_type="application/vnd.api+json")


def _user_of(server, request):
    header = request.headers.get("authorization") or ""
    user = server.authenticate(header[len("Bearer ") :] if header.startswith("Bearer ") else None)
    return None if user is None else _user_id(user)


def _add_notification_routes(router, server, prefix):
    @router.get(f"{prefix}/notifications")
    def notifications(request: Request):
        """A page of notifications, the newest first, with `meta.next` and `meta.unread`."""
        user_id = _user_of(server, request)
        if user_id is None:
            return _answer(401, {"errors": [{"status": "401", "title": "Unauthorized"}]})
        query = request.query_params
        filter = query.get("filter", "all")
        if filter not in NOTIFICATION_FILTERS:
            return _answer(400, {"errors": [{"status": "400", "title": "Unknown filter"}]})
        limit = query.get("limit", "20")
        page = server.notifications.list(
            user_id, filter, query.get("before"), int(limit) if re.fullmatch("[0-9]{1,9}", limit) else 20
        )
        meta = {"next": page["next"], "unread": server.notifications.unread_count(user_id)}
        return _answer(200, {"data": page["data"], "meta": meta})

    @router.post(f"{prefix}/notifications/read-all")
    def read_all(request: Request):
        user_id = _user_of(server, request)
        if user_id is None:
            return _answer(401, {"errors": [{"status": "401", "title": "Unauthorized"}]})
        return _answer(200, {"meta": {"updated": server.mark_all_read(user_id)}})


def _add_websocket_route(router, server, prefix):
    @router.websocket(f"{prefix}/ws")
    async def dovetail_ws(websocket: WebSocket):
        await websocket.accept()
        sink = _QueueSink(asyncio.get_running_loop())
        connection = server.connect(sink)

        async def pump():
            while True:
                item = await sink.queue.get()
                if isinstance(item, tuple):
                    await websocket.close(code=item[0], reason=item[1])
                    return
                await websocket.send_text(item)

        sender = asyncio.create_task(pump())
        try:
            while True:
                event = await websocket.receive()
                if event["type"] == "websocket.disconnect":
                    break
                # A binary frame is not JSON text, so it gets an `invalid-message` error.
                await run_in_threadpool(connection.receive, event.get("text") or "")
        except WebSocketDisconnect:
            pass
        finally:
            sender.cancel()
            connection.closed()


def _add_sse_routes(router, server, prefix):
    streams = {}

    @router.get(f"{prefix}/sse")
    async def dovetail_sse():
        sink = _QueueSink(asyncio.get_running_loop())
        connection = server.connect(sink)
        streams[connection.id] = connection

        async def events():
            try:
                yield f"event: open\ndata: {json.dumps({'connection': connection.id})}\n\n"
                while True:
                    try:
                        item = await asyncio.wait_for(sink.queue.get(), HEARTBEAT_SECONDS)
                    except TimeoutError:
                        yield ": ping\n\n"
                        continue
                    if isinstance(item, tuple):
                        return
                    yield f"data: {item}\n\n"
            finally:
                streams.pop(connection.id, None)
                connection.closed()

        return StreamingResponse(events(), media_type="text/event-stream", headers={"cache-control": "no-cache"})

    @router.post(f"{prefix}/sse/{{connection_id}}")
    async def dovetail_sse_post(connection_id: str, request: Request):
        connection = streams.get(connection_id)
        if connection is None:
            return _answer(404, {"errors": [{"status": "404", "title": "Not found"}]})
        body = await request.body()
        if len(body) > server.limits["max_message_bytes"]:
            return HttpResponse(status_code=413)
        await run_in_threadpool(connection.receive, body.decode("utf-8", errors="replace"))
        return HttpResponse(status_code=202)


def dovetail_routes(server, prefix):
    """The routes of a Dovetail server, under `prefix` (as /foreman/dovetail).

    - `GET <prefix>/ws`: the WebSocket endpoint.
    - `GET <prefix>/sse` and `POST <prefix>/sse/{connection}`: the SSE endpoint. The stream
      starts with an `open` event that has the id of the connection. Each client frame goes in
      its own POST.
    - `GET <prefix>/notifications?filter=unread|all|archived&before=<next>&limit=<n>` and
      `POST <prefix>/notifications/read-all`: the notifications of the user of the token.
    """
    router = APIRouter()
    _add_notification_routes(router, server, prefix)
    _add_websocket_route(router, server, prefix)
    _add_sse_routes(router, server, prefix)
    return router

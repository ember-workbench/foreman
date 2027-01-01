"""The HTTP API of docs/protocol.md, with no web framework.

Each request goes through these steps, in order: the version, the token, the rate limit, the
media type, and the `authorize` hook (ADR 0027). The same rules as the Node server and the
foreman-harness gem. `routes.py` connects it to FastAPI.
"""

import json
import re
from urllib.parse import parse_qsl, unquote, urlencode

from . import protocol, runtime, schema, telemetry
from .events import loads
from .principal import principal_id
from .rate_limit import RateLimiter
from .resources import path as resource_path
from .resources import registry_kind, type_of_plural
from .schema import ResourceError

NO_RUNNER = "This server has no agent runner."
_BEARER = re.compile(r"\ABearer\s+(\S+)\s*\Z", re.IGNORECASE)
_FILTER = re.compile(r"\Afilter\[([\w-]+)\]\Z")
# A whole number of the digits 0 to 9. `isdigit` also takes other digits, as "²".
_WHOLE = re.compile(r"\A0*[0-9]{1,9}\Z")
# The routes below an item that are not resources: POST /turns/{id}/stop and
# POST|GET /attachments/{id}/content.
_ACTIONS = {"turn": "stop", "attachment": "content"}
# The largest page of a list (`page[size]`). With no `page[size]`, a list has each resource.
MAX_PAGE_SIZE = 1000
# The largest attachment that the server takes by default: 10 MiB.
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024


class MemoryContentStore:
    """The bytes of the attachments, in memory. A host can give a store on disk or S3 with the
    same `put(id, media_type, data)` and `get(id)` (gives (media_type, data) or None), and
    `delete(id)` to remove the bytes with the attachment."""

    def __init__(self):
        self._items = {}

    def put(self, id, media_type, data):
        self._items[id] = (media_type, data)

    def get(self, id):
        return self._items.get(id)

    def delete(self, id):
        self._items.pop(id, None)


class Response:
    """An answer: the status, the headers and the body (bytes, or None)."""

    def __init__(self, status, body=None, media_type=protocol.MEDIA_TYPE, headers=None, raw=None):
        self.status = status
        self.headers = dict(headers or {})
        self.body = raw
        if raw is not None:
            self.headers["content-type"] = media_type
        if body is not None:
            self.headers["content-type"] = media_type
            self.body = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _problem(code, detail=None, source=None, headers=None):
    return Response(protocol.ERROR_CODES[code], protocol.error_document(code, detail, source), headers=headers)


def _attributes_of(body):
    data = body.get("data") if isinstance(body, dict) else None
    return data["attributes"] if isinstance(data, dict) and isinstance(data.get("attributes"), dict) else {}


def _related_id(body, name):
    """The id of a to-one relationship of a JSON:API body, or None."""
    data = body.get("data") if isinstance(body, dict) else None
    relationships = data.get("relationships") if isinstance(data, dict) else None
    relationship = relationships.get(name) if isinstance(relationships, dict) else None
    identifier = relationship.get("data") if isinstance(relationship, dict) else None
    if isinstance(identifier, dict) and isinstance(identifier.get("id"), str):
        return identifier["id"]
    return None


def _action_of(type_, segments):
    """The action name of a route below an item (`stop`, `content`), or None."""
    return _ACTIONS.get(type_) if len(segments) == 3 and segments[1] else None


def _route_of(path):
    """The route of a path below /foreman (/foreman/sessions/{id}) and its resource type."""
    segments = path.split("/")[1:]
    if path == "/version" or segments == ["whoami"]:
        return protocol.API_BASE + path, None
    type_ = type_of_plural(segments[0]) if segments else None
    action = _action_of(type_, segments)
    if type_ is None or (len(segments) > 2 and segments[2] != action):
        return protocol.API_BASE + "/*", None
    return f"{protocol.API_BASE}/{segments[0]}" + _item_route(segments, action), type_


def _item_route(segments, action):
    item = "/{id}" if len(segments) >= 2 and segments[1] != "" else ""
    return f"{item}/{action}" if len(segments) == 3 else item


class _Call:
    """The parts of one request that the router needs."""

    def __init__(self, method, path, query, headers, body):
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body
        self.segments = path.split("/")[1:]
        self.type_ = type_of_plural(self.segments[0]) if self.segments else None
        self.principal = None


def _filters_of(params):
    """The `filter[name]` values of the query pairs."""
    filters = {}
    for key, value in params:
        match = _FILTER.match(key)
        if match:
            filters[match.group(1)] = value
    return filters


def _related_data_id(record, name):
    """The id in the to-one relationship `name` of a stored record, or None."""
    return ((record["relationships"].get(name) or {}).get("data") or {}).get("id")


def _page_size_ok(size):
    """True when `page[size]` is not there, or is a whole number from 1 to the largest page."""
    return size is None or (_WHOLE.match(size) is not None and 1 <= int(size) <= MAX_PAGE_SIZE)


def _next_link(type_, params, next_id):
    kept = [(key, value) for key, value in params if key != "page[after]"]
    return f"{resource_path(type_)}?{urlencode([*kept, ('page[after]', next_id)])}"


def _present(record):
    """A resource object for an answer: the record, its self link, and the related link of each
    relationship (ADR 0106). In links mode, WarpDrive needs the related link."""
    self_path = resource_path(record["type"], record["id"])
    out = {**record, "links": {"self": self_path}}
    if "relationships" in record:
        out["relationships"] = {
            name: {**value, "links": {"related": f"{self_path}/{name}"}} for name, value in record["relationships"].items()
        }
    return out


class Api:
    """The HTTP API.

    Hooks:

    - `authenticate(token)` gives the principal of a bearer token, or None to refuse it.
    - `authorize(principal, action, resource)` gives True to allow the request. The action is
      list, read, create, update or delete. The resource is {"type"} or {"type", "id"}.
    - `run_turn(turn, session_id)` starts an agent turn. Without it, an agent turn fails.
    - `on_answer(approval, approved)` gets each answer of an approval.
    - `on_error(error)` gets each error that the API does not send to the client.

    `runtime` (a Runtime) runs the agent turns when there is no `run_turn` hook (ADR 0130).
    `bridge` (a Bridge) gets the machine events. `tracer` is an OpenTelemetry tracer (see
    telemetry.py): each request gets a server span, and each run of `run_turn` gets an
    `invoke_agent` span. `content_store` keeps the bytes of the attachments, up to
    `max_attachment_bytes` for each one.
    """

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(
        self,
        resources,
        authenticate,
        authorize=None,
        rate_limiter=None,
        run_turn=None,
        on_answer=None,
        on_error=None,
        bridge=None,
        tracer=None,
        runtime=None,
        content_store=None,
        max_attachment_bytes=MAX_ATTACHMENT_BYTES,
    ):
        self.resources = resources
        self.runtime = runtime
        self._contents = content_store or MemoryContentStore()
        self._max_attachment_bytes = max_attachment_bytes
        self._tracer = tracer
        self._authenticate = authenticate
        self._authorize = authorize or (lambda *_: True)
        self._limiter = rate_limiter or RateLimiter()
        self._run_turn = run_turn
        self._on_answer = on_answer
        self._on_error = on_error
        self._bridge = bridge

    def body_limit(self, path):
        """The largest body of a request, in bytes, or None. Only an upload has a limit."""
        segments = path.split("/")[1:]
        upload = len(segments) == 3 and type_of_plural(segments[0]) == "attachment" and segments[2] == "content"
        return self._max_attachment_bytes if upload else None

    def handle(self, method, path, query, headers, body):
        """Answers one request. `path` is the path below /foreman, as /sessions/1. `headers` is a
        mapping with lower-case names. `body` is bytes."""
        route, type_ = _route_of(path)
        attributes = {"http.request.method": method, "http.route": route, "url.path": protocol.API_BASE + path}
        if type_ is not None:
            attributes["foreman.resource.type"] = type_
        with telemetry.span(self._tracer, f"{method} {route}", "SERVER", attributes) as current:
            response = self._answer_request(method, path, query, headers, body)
            telemetry.end_http(current, response.status)
            return response

    def _answer_request(self, method, path, query, headers, body):
        try:
            if method == "GET" and path == "/version":
                return Response(200, {"versions": protocol.SUPPORTED_VERSIONS}, "application/json")
            return self._handle(method, path, query, headers, body)
        except ResourceError as error:
            return _problem(error.code, error.message, {"pointer": error.pointer} if error.pointer else None)
        except Exception as error:  # The API answers 500 to each error that it does not know.
            if self._on_error:
                self._on_error(error)
            return Response(500, {"errors": [{"status": "500", "title": "Internal error"}]})

    def _handle(self, method, path, query, headers, body):
        call = _Call(method, path, query, headers, body)
        version, problem = self._negotiate(headers)
        problem = problem or self._authenticated(call) or self._limited(call) or self._media_type_problem(call)
        if problem is not None:
            return problem
        response = self._route(call)
        response.headers["foreman-version"] = str(version)
        return response

    @staticmethod
    def _negotiate(headers):
        """The negotiated version and None, or None and the problem response."""
        versions = protocol.parse_version_header(headers.get("foreman-version"))
        header = {"header": protocol.VERSION_HEADER}
        if versions is None:
            return None, _problem("bad-request", f"{protocol.VERSION_HEADER} must be a list of versions.", header)
        version = protocol.negotiate_version(versions)
        if version is None:
            supported = ", ".join(str(v) for v in protocol.SUPPORTED_VERSIONS)
            return None, _problem("unsupported-version", f"This server supports the versions {supported}.", header)
        return version, None

    def _authenticated(self, call):
        """Sets the principal of the call. Gives the problem response when the token fails."""
        match = _BEARER.match(call.headers.get("authorization") or "")
        token = match.group(1) if match else None
        call.principal = self._authenticate(token) if token is not None else None
        if call.principal is None:
            detail = "The request has no bearer token." if token is None else "The server refuses the token."
            return _problem("unauthenticated", detail, headers={"www-authenticate": "Bearer"})
        return None

    def _limited(self, call):
        write = call.method not in ("GET", "HEAD")
        scope = "registry-write" if write and call.type_ and registry_kind(call.type_) else "request"
        decision = self._limiter.check(call.principal, scope)
        if decision["ok"]:
            return None
        return _problem("rate-limited", "Too many requests.", headers={"retry-after": str(decision["retry_after"])})

    @staticmethod
    def _media_type_problem(call):
        content_type = (call.headers.get("content-type") or "").strip()
        if len(call.segments) <= 2 and call.method in ("POST", "PATCH") and content_type != protocol.MEDIA_TYPE:
            return _problem("unsupported-media-type", f"The body must be {protocol.MEDIA_TYPE}.", {"header": "Content-Type"})
        return None

    def _route(self, call):
        if call.segments == ["whoami"] and call.method == "GET":
            return Response(200, {"data": {"type": "principal", "id": principal_id(call.principal)}})
        if call.type_ is not None:
            for route in (self._route_action, self._route_related, self._route_collection, self._route_item):
                response = route(call)
                if response is not None:
                    return response
        return _problem("not-found", f"No route for {call.method} {protocol.API_BASE}{call.path}.")

    def _route_action(self, call):
        segments, type_ = call.segments, call.type_
        if len(segments) != 3 or not segments[1] or segments[2] != _ACTIONS.get(type_):
            return None
        id = unquote(segments[1])
        key = (type_, call.method)
        if key == ("turn", "POST"):
            return self._stop(id, call.principal)
        if key == ("attachment", "POST"):
            return self._upload(id, call.principal, call.headers, call.body)
        if key == ("attachment", "GET"):
            return self._download(id, call.principal)
        return None

    def _route_related(self, call):
        segments = call.segments
        if len(segments) == 3 and segments[1] and call.method == "GET" and segments[2] in schema.relationships(call.type_):
            return self._related(call.type_, unquote(segments[1]), segments[2], call.principal)
        return None

    def _route_collection(self, call):
        if len(call.segments) != 1:
            return None
        if call.method == "GET":
            return self._list(call.type_, call.query, call.principal)
        if call.method == "POST":
            return self._create(call.type_, call.body, call.principal)
        return None

    def _route_item(self, call):
        if len(call.segments) != 2 or not call.segments[1]:
            return None
        id = unquote(call.segments[1])
        if call.method == "GET":
            return self._show(call.type_, id, call.principal)
        if call.method == "PATCH":
            return self._update(call.type_, id, call.body, call.principal)
        if call.method == "DELETE":
            return self._destroy(call.type_, id, call.principal)
        return None

    def _allowed(self, principal, action, type_, id=None):
        resource = {"type": type_} if id is None else {"type": type_, "id": id}
        return bool(self._authorize(principal, action, resource))

    @staticmethod
    def _forbidden():
        return _problem("forbidden", "The authorize hook refuses the request.")

    @staticmethod
    def _read(body):
        try:
            return loads((body or b"").decode("utf-8"))
        except ValueError:
            return None

    def _list(self, type_, query, principal):
        if not self._allowed(principal, "list", type_):
            return self._forbidden()
        params = parse_qsl(query or "", keep_blank_values=True)
        page = dict(params)
        size, after = page.get("page[size]"), page.get("page[after]")
        if not _page_size_ok(size):
            return _problem(
                "bad-request", f"page[size] must be a whole number from 1 to {MAX_PAGE_SIZE}.", {"parameter": "page[size]"}
            )
        records, next_id = self.resources.page(type_, _filters_of(params), after, None if size is None else int(size))
        body = {"data": [_present(r) for r in records]}
        if next_id is not None:
            body["links"] = {"next": _next_link(type_, params, next_id)}
        return Response(200, body)

    def _create(self, type_, body, principal):
        if not self._allowed(principal, "create", type_):
            return self._forbidden()
        document = self._read(body)
        if document is None:
            return _problem("bad-request", "The body is not JSON.")
        record = self._create_record(type_, document, principal)
        return Response(201, {"data": _present(record)}, headers={"location": resource_path(type_, record["id"])})

    def _show(self, type_, id, principal):
        if not self._allowed(principal, "read", type_, id):
            return self._forbidden()
        return Response(200, {"data": _present(self.resources.find(type_, id))})

    def _related(self, type_, id, name, principal):
        """The related resources of a relationship (ADR 0106): the target of `links.related`."""
        if not self._allowed(principal, "read", type_, id):
            return self._forbidden()
        definition = schema.relationships(type_)[name]
        identifiers = self._identifiers(type_, id, name, definition)
        if not all(self._allowed(principal, "read", item["type"], item["id"]) for item in identifiers):
            return self._forbidden()
        records = [_present(r) for r in (self.resources.get(i["type"], i["id"]) for i in identifiers) if r]
        return Response(200, {"data": records if definition["many"] else (records[0] if records else None)})

    def _identifiers(self, type_, id, name, definition):
        """The resource identifiers that a relationship of a record names."""
        stored = self.resources.find(type_, id)["relationships"].get(name)
        if stored is None and definition["many"] and definition["read_only"]:
            # A read-only to-many (`turn.messages`) is not in the record: its resources name the owner.
            owned = self.resources.list(definition["type"], {type_: id})
            return [{"type": r["type"], "id": r["id"]} for r in owned]
        data = (stored or {}).get("data")
        return [data] if isinstance(data, dict) else list(data or [])

    def _update(self, type_, id, body, principal):
        if not self._allowed(principal, "update", type_, id):
            return self._forbidden()
        document = self._read(body)
        if document is None:
            return _problem("bad-request", "The body is not JSON.")
        return Response(200, {"data": _present(self._update_record(type_, id, document))})

    def _destroy(self, type_, id, principal):
        if not self._allowed(principal, "delete", type_, id):
            return self._forbidden()
        if not self._delete_record(type_, id):
            return _problem("not-found", f"No {type_} has the id {id}.")
        return Response(204)

    def _stop(self, id, principal):
        """Stop: the turn, its running tool calls and the session (ADR 0101)."""
        if not self._allowed(principal, "update", "turn", id):
            return self._forbidden()
        self.resources.find("turn", id)
        if self.runtime is not None:
            self.runtime.stop(id)
            with self.runtime.lock:
                turn = runtime.cancel_turn(self.resources, self._bridge, id)
        else:
            turn = runtime.cancel_turn(self.resources, self._bridge, id)
        return Response(200, {"data": _present(turn)})

    def _upload(self, id, principal, headers, body):
        if not self._allowed(principal, "update", "attachment", id):
            return self._forbidden()
        attachment = self.resources.find("attachment", id)
        if attachment["attributes"]["size"] is not None:
            raise ResourceError("conflict", "The attachment has its content.")
        data = body or b""
        if len(data) > self._max_attachment_bytes:
            raise ResourceError("invalid", f"The file is larger than {self._max_attachment_bytes} bytes.")
        media_type = (headers.get("content-type") or attachment["attributes"]["mediaType"]).strip()
        url = resource_path("attachment", id) + "/content"
        try:
            self._contents.put(id, media_type, data)
            attachment = self.resources.patch("attachment", id, {"size": len(data), "url": url})
        except Exception:
            # The attachment was deleted during the upload.
            if self.resources.get("attachment", id) is None:
                self._delete_content(id)
            raise
        return Response(200, {"data": _present(attachment)})

    def _download(self, id, principal):
        if not self._allowed(principal, "read", "attachment", id):
            return self._forbidden()
        self.resources.find("attachment", id)
        content = self._contents.get(id)
        if content is None:
            raise ResourceError("not-found", f"The attachment {id} has no content.")
        return Response(200, media_type=content[0], raw=content[1])

    # The rules of each type (ADR 0027).

    def _create_record(self, type_, body, principal):
        if type_ == "turn":
            return self._create_turn(body, principal)
        if type_ == "message":
            return self._create_message(body, principal)
        if type_ in ("tool-call", "approval"):
            raise ResourceError("invalid", f"Only the server makes a {type_}.", "/data/type")
        return self.resources.create(type_, body)

    def _update_record(self, type_, id, body):
        if type_ == "turn":
            raise ResourceError("invalid", "A turn does not change.", "/data/attributes")
        if type_ == "message":
            raise ResourceError("invalid", "A message does not change. Edit makes a new turn.", "/data/attributes")
        if type_ == "tool-call":
            raise ResourceError("invalid", "Only the server makes a tool-call.", "/data/type")
        if type_ == "approval":
            return self._answer(id, body)
        if type_ == "session":
            self._check_mode(id, _attributes_of(body).get("mode"))
        return self.resources.update(type_, id, body)

    def _check_mode(self, session_id, mode):
        attributes = self.resources.find("session", session_id)["attributes"]
        if mode is not None and mode != attributes["mode"] and attributes["state"] != "idle":
            raise ResourceError("invalid", "The mode can change only when the session is idle.", "/data/attributes/mode")

    def _create_turn(self, body, principal):
        session_id = _related_id(body, "session")
        if session_id is None:
            raise ResourceError("invalid", "A turn needs a session.", "/data/relationships/session")
        attributes = _attributes_of(body)
        self._check_turn_author(attributes, principal)
        self._check_turn_session(attributes, self.resources.get("session", session_id))
        turn = self.resources.create("turn", body)
        if turn["attributes"]["author"] == "user":
            now = self.resources.now()
            return self.resources.patch("turn", turn["id"], {"state": "done", "startedAt": now, "endedAt": now})
        if self._run_turn:
            return self._start_turn(turn, session_id)
        if self.runtime is not None:
            return self._submit(turn, session_id)
        if self._bridge:
            event = {"type": "machine", "machine": "turn", "id": turn["id"], "event": "fail", "args": [NO_RUNNER]}
            self._bridge.emit(session_id, event)
        return self.resources.patch("turn", turn["id"], {"state": "error"})

    def _check_turn_author(self, attributes, principal):
        author_id = attributes.get("authorId")
        if attributes.get("author") == "user" and author_id != principal_id(principal):
            raise ResourceError("invalid", "The authorId of a user turn is the id of the user.", "/data/attributes/authorId")
        by_agent = attributes.get("author") == "agent" and isinstance(author_id, str)
        if by_agent and self.resources.get("agent", author_id) is None:
            raise ResourceError("invalid", f"No agent has the id {author_id}.", "/data/attributes/authorId")

    def _check_turn_session(self, attributes, session):
        if session is None:
            return
        if session["attributes"]["state"] in runtime.BUSY:
            raise ResourceError("session-busy", "An agent turn of the session runs.")
        if attributes.get("author") == "agent" and runtime.budget_spent(runtime.budget_of(self.resources, session)):
            raise ResourceError("budget-exceeded", "The budget of the session is spent.")

    def _submit(self, turn, session_id):
        """The session takes the agents of the turn, and the runtime runs them (ADR 0130)."""
        agents = [ref["id"] for ref in ((turn["relationships"].get("agents") or {}).get("data") or [])]
        agents = agents or [turn["attributes"]["authorId"]]
        writer = runtime.Writer(self.resources, self._bridge)
        with self.runtime.lock:
            session = self.resources.find("session", session_id)
            # The check of the session came before the lock: another turn can have it now.
            if session["attributes"]["state"] not in ("idle", "userTurn"):
                self.resources.delete("turn", turn["id"])
                self._check_turn_session(turn["attributes"], session)
                raise ResourceError("conflict", "The session is not ready for an agent turn.")
            session = self._set_mode(writer, session, turn["attributes"].get("mode"))
            writer.fire(session, "submit", agents, session_id=session_id, mode=session["attributes"]["mode"])
        self.runtime.start(turn, session_id, agents)
        return self.resources.find("turn", turn["id"])

    @staticmethod
    def _set_mode(writer, session, mode):
        """The mode of a turn becomes the mode of its idle session. Gives the session."""
        if mode is None or session["attributes"]["state"] != "idle" or mode == session["attributes"]["mode"]:
            return session
        return writer.fire(session, "setMode", mode, session_id=session["id"])

    def _start_turn(self, turn, session_id):
        """Calls the run_turn hook in an `invoke_agent` span. The span ends when the hook returns,
        so a hook that runs the turn in the background ends the span early."""
        agent_id = turn["attributes"]["authorId"]
        agent = self.resources.get("agent", agent_id)
        name = agent["attributes"]["name"] if agent else agent_id
        names = telemetry.GEN_AI
        attributes = {
            names["operation_name"]: telemetry.INVOKE_AGENT,
            names["agent_name"]: name,
            names["agent_id"]: agent_id,
            names["conversation_id"]: session_id,
        }
        model = agent["attributes"].get("model") if agent else None
        if model is not None:
            attributes[names["request_model"]] = model
        attributes[names["turn_id"]] = turn["id"]
        with telemetry.span(self._tracer, f"{telemetry.INVOKE_AGENT} {name}", "INTERNAL", attributes) as current:
            self._run_turn(turn, session_id)
            found = self.resources.find("turn", turn["id"])
            current.set_attribute(names["turn_state"], found["attributes"]["state"])
            return found

    def _create_message(self, body, principal):
        turn_id = _related_id(body, "turn")
        if turn_id is None:
            raise ResourceError("invalid", "A message needs a turn.", "/data/relationships/turn")
        turn = self.resources.get("turn", turn_id)
        own = (
            turn is not None
            and turn["attributes"]["author"] == "user"
            and turn["attributes"]["authorId"] == principal_id(principal)
        )
        if not own:
            raise ResourceError("invalid", "A client adds a message only to its own user turn.", "/data/relationships/turn")
        if _attributes_of(body).get("role") != "user":
            raise ResourceError("invalid", "A client adds only user messages.", "/data/attributes/role")
        return self.resources.create("message", body)

    def _answer(self, id, body):
        self.resources.find("approval", id)
        data = schema.check_write("approval", body)
        if "id" in data and data["id"] != id:
            raise ResourceError("conflict", f"The id must be {id}.", "/data/id")
        answer = (data.get("attributes") or {}).get("answer")
        with self.resources.lock:  # Only one of two answers at the same time can pass.
            if self.resources.find("approval", id)["attributes"]["state"] != "pending":
                raise ResourceError("invalid", "The approval has an answer.", "/data/attributes/answer")
            answered = self.resources.patch("approval", id, {"answer": answer, "state": "answered"})
        approved = answer is True or answer in ("approve", "approved")
        if self._on_answer:
            self._on_answer(answered, approved)
        self._resume(answered, approved)
        return answered

    def _session_of_turn(self, turn_id):
        turn = self.resources.get("turn", turn_id)
        return ((turn or {}).get("relationships", {}).get("session") or {}).get("data", {}).get("id")

    def _resume(self, approval, approved):
        """Sends `tool.resume` to the room of the session, and wakes the waiting tool call."""
        tool_call = _related_data_id(approval, "toolCall")
        turn_id = _related_data_id(approval, "turn")
        if tool_call is None or turn_id is None:
            return
        reason = None if approved else runtime.DENIED
        session_id = self._session_of_turn(turn_id)
        if self._bridge is not None and session_id is not None:
            event = {
                "type": "tool.resume",
                "toolCall": tool_call,
                "turn": turn_id,
                "approval": approval["id"],
                "approved": approved,
            }
            self._bridge.emit(session_id, {**event, **({"reason": reason} if reason else {})})
        if self.runtime is not None:
            self.runtime.resume(approval["id"], approved, reason)

    def _delete_record(self, type_, id):
        if type_ == "session":
            return self._delete_session(id)
        if type_ == "attachment":
            return self._delete_attachment(id)
        return self.resources.delete(type_, id)

    def _delete_attachment(self, id):
        """Deletes an attachment and its bytes."""
        if self.resources.get("attachment", id) is None:
            return False
        self._delete_content(id)  # Before the record: when it fails, the client can try again.
        deleted = self.resources.delete("attachment", id)
        self._delete_content(id)  # An upload can add the bytes until the record is gone.
        return deleted

    def _delete_content(self, id):
        """Deletes the bytes of an attachment. A content store of a host can have no `delete`."""
        delete = getattr(self._contents, "delete", None)
        if delete is None:
            return
        try:
            delete(id)
        except Exception:  # A store can raise for an id that has no bytes.
            if self._contents.get(id) is not None:
                raise

    def _delete_session(self, id):
        """Stops the turn of a session, and deletes the session with its turns, messages, tool
        calls, approvals and attachments."""
        if self.resources.get("session", id) is None:
            return False
        self._delete_parts(id)
        deleted = self.resources.delete("session", id)
        self._delete_parts(id)  # A request can add a turn or an attachment until the session is gone.
        return deleted

    def _delete_parts(self, session_id):
        """Deletes the attachments and the turns of a session."""
        for attachment in self.resources.list("attachment", {"session": session_id}):
            self._delete_attachment(attachment["id"])
        # A run makes the turns of its next agents until it stops, so the list can be old.
        while turns := self.resources.list("turn", {"session": session_id}):
            for turn in turns:
                self._stop_and_delete_turn(turn["id"])

    def _stop_and_delete_turn(self, id):
        if self.runtime is None:
            self._delete_turn(id)
            return
        with self.runtime.lock:  # The run that stops can write no message between the deletes.
            self.runtime.stop(id)
            self._delete_turn(id)

    def _delete_turn(self, id):
        self._delete_turn_records(id)  # Before the turn: the room of a message comes from its turn.
        self.resources.delete("turn", id)
        self._delete_turn_records(id)  # A request can add a message until the turn is gone.

    def _delete_turn_records(self, turn_id):
        for type_ in ("message", "tool-call", "approval"):
            for record in self.resources.list(type_, {"turn": turn_id}):
                self.resources.delete(type_, record["id"])

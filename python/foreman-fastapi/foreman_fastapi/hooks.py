"""The hooks of the registry (ADR 0008, ADR 0029).

A hook names a session event: its type (`machine`), its type and kind
(`notification.run-done`), or `*`. The server sends `{hook, event}` to the URL of each enabled
hook that names the event, as a signed POST of the webhook client.
"""

import threading


def hook_matches(pattern, event):
    if pattern in ("*", event["type"]):
        return True
    return event["type"] == "notification" and pattern == f"notification.{event.get('kind')}"


def _thread(work):
    threading.Thread(target=work, daemon=True).start()


class Hooks:
    """`webhooks` is the webhook client. `spawn(work)` runs each send in the background
    (default: a new thread), so a slow hook does not stop the turn. Errors go to `on_error`."""

    def __init__(self, resources, webhooks, on_error=None, spawn=None):
        self.resources = resources
        self._webhooks = webhooks
        self._on_error = on_error
        self._spawn = spawn or _thread
        self._lock = threading.Lock()
        self._hooks = None
        # shortcut: the cache is per process; a hook that another process changes shows here only
        # after a change in this process. Upgrade to a broker notice when needed.
        resources.on_change(lambda change: self._clear() if change["type"] == "hook" else None)

    def _cached(self):
        """The hook records, listed once and again only after a hook changes (not for each token)."""
        with self._lock:
            if self._hooks is None:
                self._hooks = self.resources.list("hook")
            return self._hooks

    def _clear(self):
        with self._lock:
            self._hooks = None

    def attach(self, bridge):
        bridge.on_event(self.dispatch)

    def dispatch(self, event):
        try:
            hooks = self._cached()
        except Exception as error:  # A store that fails must not stop the session.
            return self._report(error)
        for hook in hooks:
            attributes = hook["attributes"]
            if attributes["enabled"] and hook_matches(attributes["event"], event):
                self._spawn(lambda attributes=attributes: self._send(attributes, event))
        return None

    def _report(self, error):
        if self._on_error:
            self._on_error(error)

    def _send(self, attributes, event):
        try:
            self._webhooks.call(attributes["url"], {"hook": attributes["name"], "event": event})
        except Exception as error:  # A hook that fails must not stop the session.
            self._report(error)

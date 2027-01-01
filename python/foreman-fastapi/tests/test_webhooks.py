import hashlib
import hmac
import unittest

from foreman_fastapi import Resources
from foreman_fastapi.hooks import Hooks, hook_matches
from foreman_fastapi.webhooks import WebhookError, Webhooks, is_allowed_host, sign, verify


def PUBLIC(host):
    return ["93.184.216.34"]


def fake(status=200, body=b'{"ok": true}'):
    sent = []

    def transport(url, headers, data, timeout):
        sent.append((url, headers, data))
        return status, body

    return transport, sent


class WebhooksTest(unittest.TestCase):
    def test_sign_and_verify(self):
        header = sign("s", 1000, '{"a":1}')
        digest = hmac.new(b"s", b'1000.{"a":1}', hashlib.sha256).hexdigest()
        self.assertEqual(f"t=1000,v1={digest}", header)
        self.assertTrue(verify("s", header, '{"a":1}', now=1300))
        self.assertFalse(verify("s", header, '{"a":1}', now=1301))
        self.assertFalse(verify("s", header, '{"a":2}', now=1000))
        self.assertFalse(verify("other", header, '{"a":1}', now=1000))
        self.assertFalse(verify("s", "t=1,v1=zz", "", now=1))

    def test_the_allow_list(self):
        self.assertTrue(is_allowed_host("Tools.Example.com", ["tools.example.com"]))
        self.assertTrue(is_allowed_host("a.example.com", ["*.example.com"]))
        self.assertFalse(is_allowed_host("example.com.evil.test", ["*.example.com"]))
        self.assertFalse(is_allowed_host("evil.test", ["tools.example.com"]))

    def test_a_call_is_a_signed_post_of_json(self):
        transport, sent = fake()
        hooks = Webhooks(resolver=PUBLIC, allow=["h.test"], secret="s", transport=transport, clock=lambda: 1000.5)
        self.assertEqual({"ok": True}, hooks.call("https://h.test/x", {"a": 1}))
        url, headers, data = sent[0]
        self.assertEqual("https://h.test/x", url)
        self.assertEqual("application/json", headers["content-type"])
        self.assertTrue(verify("s", headers["foreman-signature"], data.decode(), now=1000))

    def test_a_call_refuses_an_unsafe_url(self):
        transport, sent = fake()
        hooks = Webhooks(resolver=PUBLIC, allow=["h.test"], secret="s", transport=transport)
        for url in ("http://h.test/x", "https://user:pw@h.test/x", "https://other.test/x", "https://10.0.0.1/x", "not a url"):
            with self.assertRaises(WebhookError, msg=url):
                hooks.call(url, {})
        self.assertEqual([], sent)
        Webhooks(resolver=PUBLIC, allow=["h.test"], secret="s", transport=transport, allow_http=True).call("http://h.test/x", {})
        self.assertEqual(1, len(sent))

    def test_a_call_refuses_a_host_that_resolves_to_a_private_address(self):
        # ADR 0108.
        transport, sent = fake()
        addresses = [
            "10.0.0.5",
            "127.0.0.1",
            "169.254.169.254",
            "192.168.1.1",
            "::1",
            "fe80::1",
            "fd00::1",
            "::ffff:127.0.0.1",
            "0.0.0.0",
        ]
        for address in addresses:
            hooks = Webhooks(
                allow=["h.test"], secret="s", transport=transport, resolver=lambda host, a=address: ["93.184.216.34", a]
            )
            with self.assertRaisesRegex(WebhookError, "private, loopback or link-local", msg=address):
                hooks.call("https://h.test/x", {})
        with self.assertRaisesRegex(WebhookError, "does not resolve"):
            Webhooks(allow=["h.test"], secret="s", transport=transport, resolver=lambda host: []).call("https://h.test/x", {})
        with self.assertRaises(WebhookError):
            Webhooks(allow=["127.0.0.1"], secret="s", transport=transport, resolver=PUBLIC).call("https://127.0.0.1/x", {})
        self.assertEqual([], sent)
        local = Webhooks(
            allow=["h.test"], secret="s", transport=transport, resolver=lambda host: ["127.0.0.1"], allow_private=True
        )
        local.call("https://h.test/x", {})
        self.assertEqual(1, len(sent))

    def test_a_call_refuses_a_bad_answer(self):
        for status, body in ((302, b"{}"), (500, b"{}"), (200, b"not json"), (200, b'"' + b"x" * (1024 * 1024) + b'"')):
            transport, _ = fake(status, body)
            with self.assertRaises(WebhookError, msg=status):
                Webhooks(resolver=PUBLIC, allow=["h.test"], secret="s", transport=transport).call("https://h.test/x", {})

    def test_a_call_needs_a_secret(self):
        with self.assertRaises(WebhookError):
            Webhooks(resolver=PUBLIC, allow=["h.test"], secret=None, transport=fake()[0]).call("https://h.test/x", {})


class HooksTest(unittest.TestCase):
    def test_hook_matches(self):
        self.assertTrue(hook_matches("*", {"type": "machine"}))
        self.assertTrue(hook_matches("machine", {"type": "machine"}))
        self.assertTrue(hook_matches("notification.run-done", {"type": "notification", "kind": "run-done"}))
        self.assertFalse(hook_matches("notification.error", {"type": "notification", "kind": "run-done"}))
        self.assertFalse(hook_matches("token.delta", {"type": "machine"}))

    def test_each_enabled_hook_that_names_the_event_gets_it(self):
        resources = Resources()

        def body(name, event, enabled=True):
            attributes = {"name": name, "event": event, "url": f"https://h.test/{name}", "enabled": enabled}
            return {"data": {"type": "hook", "attributes": attributes}}

        resources.create("hook", body("all", "*"))
        resources.create("hook", body("machines", "machine"))
        resources.create("hook", body("off", "*", False))
        resources.create("hook", body("tokens", "token.delta"))
        calls, errors = [], []

        class Client:
            def call(self, url, payload):
                calls.append((url, payload))
                if url.endswith("machines"):
                    raise WebhookError("down")

        hooks = Hooks(resources, Client(), on_error=errors.append, spawn=lambda work: work())
        hooks.dispatch({"type": "machine", "machine": "turn"})
        self.assertEqual(
            [
                ("https://h.test/all", {"hook": "all", "event": {"type": "machine", "machine": "turn"}}),
                ("https://h.test/machines", {"hook": "machines", "event": {"type": "machine", "machine": "turn"}}),
            ],
            calls,
        )
        self.assertEqual(1, len(errors))

    def test_a_token_stream_does_not_list_the_hooks_for_each_token(self):
        resources = Resources()
        lists = []
        store_list = resources.store.list
        resources.store.list = lambda type_: (lists.append(type_), store_list(type_))[1]
        calls = []

        class Client:
            def call(self, url, payload):
                calls.append(url)

        hooks = Hooks(resources, Client(), spawn=lambda work: work())
        for index in range(50):
            hooks.dispatch({"type": "token.delta", "text": str(index)})
        self.assertLessEqual(lists.count("hook"), 1)
        attributes = {"name": "deltas", "event": "token.delta", "url": "https://h.test/deltas"}
        hook = resources.create("hook", {"data": {"type": "hook", "attributes": attributes}})
        hooks.dispatch({"type": "token.delta", "text": "x"})
        self.assertEqual(["https://h.test/deltas"], calls)
        resources.patch("hook", hook["id"], {"enabled": False})
        hooks.dispatch({"type": "token.delta", "text": "y"})
        self.assertEqual(1, len(calls))


class AnswerTest(unittest.TestCase):
    def test_an_answer_with_nan_is_not_json(self):
        def call(answer):
            client = Webhooks(["a.test"], "s", transport=lambda *_: (200, answer), resolver=lambda _: ["93.184.216.34"])
            return client.call("https://a.test/x", {})

        self.assertEqual({"a": 1}, call(b'{"a": 1}'))
        for answer in (b"NaN", b'{"a": Infinity}', b"\xff", b""):
            with self.assertRaisesRegex(WebhookError, "not JSON"):
                call(answer)


class ForemanHooksTest(unittest.TestCase):
    def test_the_server_sends_its_events_to_the_hooks(self):
        from foreman_fastapi import Foreman

        calls = []

        class Client:
            def call(self, url, payload):
                calls.append(payload["hook"])

        foreman = Foreman(authenticate=lambda _: None, webhooks=Client(), hook_spawn=lambda work: work())
        foreman.resources.create("session", {"data": {"type": "session", "id": "s1", "attributes": {"mode": "strict"}}})
        attributes = {"name": "all", "event": "*", "url": "https://h.test/all"}
        foreman.resources.create("hook", {"data": {"type": "hook", "attributes": attributes}})
        foreman.bridge.emit("s1", {"type": "error", "code": "x", "message": "y"})
        self.assertEqual(["all"], calls)

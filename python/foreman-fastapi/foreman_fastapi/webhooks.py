"""Webhook calls (ADR 0009, ADR 0029), with the rules of packages/server/src/webhook.ts.

The server sends a signed POST of JSON to the URL of a webhook tool or a hook. The header
`Foreman-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` signs it. An allow
list of hosts protects against SSRF: the server calls only a host on the list, only `https:`
unless `allow_http`, never a URL with a user name or a password, and never follows a redirect.
An answer must be 2xx JSON of 1 MiB or less. A host that resolves to a private, loopback or
link-local address is refused, unless `allow_private` (ADR 0108).
"""

import hashlib
import hmac
import ipaddress
import json
import re
import socket
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from .events import loads

SIGNATURE_HEADER = "foreman-signature"
MAX_RESPONSE_BYTES = 1024 * 1024
_SIGNATURE = re.compile(r"\At=(\d+),v1=([0-9a-f]{64})\Z")


class WebhookError(Exception):
    pass


# The address ranges that a webhook never calls (ADR 0108). The same list in each language.
PRIVATE_RANGES = [
    ipaddress.ip_network(range_)
    for range_ in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "::/128",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
    )
]


def resolve(host):
    """The default resolver: the addresses of a host name, or [] when it does not resolve."""
    try:
        return sorted({info[4][0] for info in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)})
    except OSError:
        return []


def _address(text):
    try:
        return ipaddress.ip_address(text.split("%")[0])
    except ValueError:
        return None


def is_private_address(text):
    """True when the address is in a private, loopback, link-local or unspecified range. An
    IPv4-mapped IPv6 address counts as its IPv4 address."""
    address = _address(text)
    if address is None:
        return False
    if address.version == 6 and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return any(address in network for network in PRIVATE_RANGES if network.version == address.version)


def _digest(secret, timestamp, body):
    return hmac.new(secret.encode("utf-8"), f"{timestamp}.{body}".encode(), hashlib.sha256).hexdigest()


def sign(secret, now, body):
    """The signature header of `body` (text) at the time `now` (seconds)."""
    timestamp = int(now)
    return f"t={timestamp},v1={_digest(secret, timestamp, body)}"


def verify(secret, header, body, now=None, tolerance=300):
    """True when `header` signs `body` with `secret`, no more than `tolerance` seconds from
    `now`. A receiver of a webhook uses it."""
    match = _SIGNATURE.match(header or "")
    if match is None:
        return False
    timestamp = int(match.group(1))
    if abs(int(time.time() if now is None else now) - timestamp) > tolerance:
        return False
    return hmac.compare_digest(_digest(secret, timestamp, body), match.group(2))


def is_allowed_host(host, allow):
    """True when `host` is on the allow list: a host name, or `*.` and a domain."""
    name = host.lower()
    return any(name.endswith(rule.lower()[1:]) if rule.startswith("*.") else name == rule.lower() for rule in allow)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def urllib_transport(url, headers, body, timeout):
    """Sends the POST with no redirect. Gives (status, at most 1 MiB + 1 byte of the body)."""
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        response = urllib.request.build_opener(_NoRedirect).open(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        return error.code, b""
    with response:
        return response.status, response.read(MAX_RESPONSE_BYTES + 1)


class Webhooks:
    """The webhook client of the server, for webhook tools and hooks.

    `allow` is the allow list of hosts. `secret` is the HMAC secret (resolve it from the vault,
    as `vault.resolve("vault:webhook-secret")`). `transport(url, headers, body, timeout)` gives
    (status, body bytes); the default uses urllib.
    """

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(
        self, allow, secret, allow_http=False, transport=None, timeout=10, clock=time.time, resolver=resolve, allow_private=False
    ):
        """`resolver(host)` gives the addresses of a host (tests give a fake). `allow_private`
        lets a webhook on a private address through, for local development only."""
        self.allow = list(allow)
        self._resolver = resolver
        self._allow_private = allow_private
        self._secret = secret
        self._allow_http = allow_http
        self._transport = transport or urllib_transport
        self._timeout = timeout
        self._clock = clock

    def _check(self, url):
        try:
            parts = urlsplit(url)
            host = parts.hostname
        except ValueError as error:
            raise WebhookError(f"The webhook URL is not valid: {url}") from error
        self._check_scheme(parts)
        if not host or not is_allowed_host(host, self.allow):
            raise WebhookError(f"The host {host} is not on the webhook allow list.")
        if not self._allow_private:
            self._check_addresses(host)

    def _check_scheme(self, parts):
        if parts.scheme != "https" and not (self._allow_http and parts.scheme == "http"):
            raise WebhookError("A webhook URL must use https.")
        if parts.username is not None or parts.password is not None:
            raise WebhookError("A webhook URL must not hold a user name or a password.")

    def _check_addresses(self, host):
        # shortcut: the check resolves the host, and the transport resolves it again, so a DNS
        # answer that changes between the two (rebinding) is not seen. Pin the address in the
        # connection to close it (ADR 0108).
        addresses = [host] if _address(host) is not None else list(self._resolver(host))
        if not addresses:
            raise WebhookError(f"The host {host} does not resolve.")
        if any(is_private_address(address) for address in addresses):
            raise WebhookError(f"The host {host} resolves to a private, loopback or link-local address.")

    def call(self, url, payload):
        """Sends a signed POST of `payload` as JSON, and gives the JSON answer."""
        self._check(url)
        if not self._secret:
            raise WebhookError("The server has no secret for webhook signatures.")
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
        headers = {
            "content-type": "application/json",
            "accept": "application/json",
            SIGNATURE_HEADER: sign(self._secret, self._clock(), body),
        }
        try:
            status, answer = self._transport(url, headers, body.encode("utf-8"), self._timeout)
        except OSError as error:
            raise WebhookError(f"The webhook call failed: {error}") from error
        if not 200 <= status <= 299:
            raise WebhookError(f"The webhook answered with the status {status}.")
        if len(answer) > MAX_RESPONSE_BYTES:
            raise WebhookError(f"The webhook answer is too large: more than {MAX_RESPONSE_BYTES} bytes.")
        try:
            return loads(answer)
        except ValueError as error:
            raise WebhookError("The webhook answer is not JSON.") from error

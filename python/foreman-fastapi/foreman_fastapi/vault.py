"""The secrets vault (ADR 0009, ADR 0029): provider keys and tool secrets, encrypted at rest.

AES-256-GCM, in the format of the Node vault (packages/server/src/vault.ts), so the two servers
open the same sealed values. Each secret has its own random data key. The host key (32 bytes)
or the KMS hook of the host (`wrap`, `unwrap`) wraps the data key. The name of the secret is the
additional data of the cipher, so a sealed value does not open under another name. The server
never sends a secret to a client.
"""

import base64
import json
import os
import threading

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KEY_BYTES = 32
IV_BYTES = 12
TAG_BYTES = 16
DATA_KEY_AAD = "foreman-vault:data-key"


class VaultError(Exception):
    pass


class MemoryVaultStore:
    """Where the sealed secrets stay. The values are JSON text, never the secret."""

    def __init__(self):
        self._values = {}
        self._lock = threading.Lock()

    def get(self, name):
        with self._lock:
            return self._values.get(name)

    def set(self, name, sealed):
        with self._lock:
            self._values[name] = sealed

    def delete(self, name):
        with self._lock:
            return self._values.pop(name, None) is not None

    def list(self):
        with self._lock:
            return sorted(self._values)


def _b64(raw):
    return base64.b64encode(raw).decode("ascii")


def _seal(key, plain, aad):
    iv = os.urandom(IV_BYTES)
    out = AESGCM(key).encrypt(iv, plain, aad.encode("utf-8"))
    return {"iv": _b64(iv), "tag": _b64(out[-TAG_BYTES:]), "data": _b64(out[:-TAG_BYTES])}


def _open(key, sealed, aad):
    try:
        iv, tag, data = (base64.b64decode(sealed[part]) for part in ("iv", "tag", "data"))
        if len(iv) != IV_BYTES or len(tag) != TAG_BYTES:
            raise ValueError("The IV or the tag does not have the size of the format.")
        return AESGCM(key).decrypt(iv, data + tag, aad.encode("utf-8"))
    except (InvalidTag, ValueError, KeyError, TypeError) as error:
        raise VaultError("The vault cannot open the secret: the key or the value is wrong.") from error


class _HostKey:
    """A KMS hook on a host key, with AES-256-GCM."""

    def __init__(self, key):
        if len(key) != KEY_BYTES:
            raise VaultError(f"The vault key must have {KEY_BYTES} bytes.")
        self._key = bytes(key)

    def wrap(self, data_key):
        return json.dumps(_seal(self._key, data_key, DATA_KEY_AAD), separators=(",", ":"))

    def unwrap(self, wrapped):
        try:
            parsed = json.loads(wrapped)
        except ValueError as error:
            raise VaultError("The wrapped key is not valid.") from error
        return _open(self._key, parsed, DATA_KEY_AAD)


def _aad(name):
    return f"foreman-vault:v1:{name}"


class Vault:
    """`key` (32 bytes) or `kms` (an object with `wrap(data_key)` and `unwrap(wrapped)`).
    `store` keeps the sealed values (default: memory). `env` gives the values of `env:<NAME>`
    references (default: none)."""

    def __init__(self, key=None, kms=None, store=None, env=None):
        if kms is not None:
            self._wrapper = kms
        elif key is not None:
            self._wrapper = _HostKey(key)
        else:
            raise VaultError("The vault needs a key or a KMS hook.")
        self.store = store if store is not None else MemoryVaultStore()
        self._env = env or {}

    def put(self, name, secret):
        """Encrypts and keeps a secret. It replaces a secret with the same name."""
        data_key = os.urandom(KEY_BYTES)
        sealed = {"v": 1, "alg": "A256GCM", "key": self._wrapper.wrap(data_key)}
        sealed.update(_seal(data_key, secret.encode("utf-8"), _aad(name)))
        self.store.set(name, json.dumps(sealed, separators=(",", ":")))

    def reveal(self, name):
        """The secret, or None when the vault does not have it. Only for the server."""
        text = self.store.get(name)
        if text is None:
            return None
        try:
            sealed = json.loads(text)
        except ValueError as error:
            raise VaultError("The sealed value is not JSON.") from error
        if not (isinstance(sealed, dict) and sealed.get("v") == 1 and sealed.get("alg") == "A256GCM"):
            raise VaultError("The sealed value is not valid.")
        data_key = self._wrapper.unwrap(sealed.get("key"))
        if len(data_key) != KEY_BYTES:
            raise VaultError("The data key is not valid.")
        return _open(data_key, sealed, _aad(name)).decode("utf-8")

    def delete(self, name):
        return self.store.delete(name)

    def resolve(self, ref):
        """The secret of a `vault:<name>` or `env:<NAME>` reference, or None."""
        scheme, _, name = (ref or "").partition(":")
        if scheme == "vault":
            return self.reveal(name)
        if scheme == "env":
            return self._env.get(name)
        raise VaultError(f"The vault cannot resolve the reference {ref}.")

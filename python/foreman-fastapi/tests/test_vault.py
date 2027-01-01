import base64
import contextlib
import json
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from foreman_fastapi.vault import MemoryVaultStore, Vault, VaultError

NODE = json.loads((Path(__file__).parent / "fixtures" / "vault.json").read_text())
KEY = bytes([7]) * 32


class VaultTest(unittest.TestCase):
    def test_opens_a_secret_that_the_node_vault_sealed(self):
        store = MemoryVaultStore()
        store.set(NODE["name"], NODE["sealed"])
        self.assertEqual(NODE["secret"], Vault(key=KEY, store=store).reveal(NODE["name"]))

    def test_a_secret_does_not_open_under_another_name_or_key(self):
        store = MemoryVaultStore()
        store.set("other", NODE["sealed"])
        with self.assertRaises(VaultError):
            Vault(key=KEY, store=store).reveal("other")
        store.set(NODE["name"], NODE["sealed"])
        with self.assertRaises(VaultError):
            Vault(key=bytes(32), store=store).reveal(NODE["name"])

    def test_put_reveal_delete_and_the_format(self):
        vault = Vault(key=KEY)
        vault.put("openai", "sk-1")
        sealed = json.loads(vault.store.get("openai"))
        self.assertEqual({"v", "alg", "key", "iv", "tag", "data"}, set(sealed))
        self.assertEqual((1, "A256GCM"), (sealed["v"], sealed["alg"]))
        self.assertNotIn("sk-1", vault.store.get("openai"))
        self.assertEqual("sk-1", vault.reveal("openai"))
        self.assertIsNone(vault.reveal("nope"))
        self.assertTrue(vault.delete("openai"))
        self.assertIsNone(vault.reveal("openai"))

    def test_each_secret_and_each_data_key_has_a_new_iv(self):
        vault = Vault(key=KEY)
        ivs = []
        for name in ("a", "b"):
            vault.put(name, "same")
            sealed = json.loads(vault.store.get(name))
            ivs += [sealed["iv"], json.loads(sealed["key"])["iv"]]
        self.assertEqual([12] * 4, [len(base64.b64decode(iv)) for iv in ivs])
        self.assertEqual(4, len(set(ivs)))

    def test_resolve_takes_vault_and_env_references(self):
        vault = Vault(key=KEY, env={"KEY": "from-env"})
        vault.put("a", "from-vault")
        self.assertEqual(
            ("from-vault", "from-env", None), (vault.resolve("vault:a"), vault.resolve("env:KEY"), vault.resolve("env:NO"))
        )
        with self.assertRaises(VaultError):
            vault.resolve("file:x")

    def test_a_kms_hook_wraps_the_data_key(self):
        class Kms:
            def wrap(self, data_key):
                return data_key.hex()

            def unwrap(self, wrapped):
                return bytes.fromhex(wrapped)

        vault = Vault(kms=Kms())
        vault.put("a", "b")
        self.assertEqual("b", vault.reveal("a"))

    def test_the_key_must_have_32_bytes(self):
        with self.assertRaises(VaultError):
            Vault(key=b"short")
        with self.assertRaises(VaultError):
            Vault()

    def test_the_iv_of_a_sealed_value_has_12_bytes(self):
        class Kms:
            def unwrap(self, wrapped):
                return KEY

        def b64(raw):
            return base64.b64encode(raw).decode("ascii")

        vault = Vault(kms=Kms())
        opened = []
        for size in range(8, 18):
            iv = bytes(size)
            out = AESGCM(KEY).encrypt(iv, b"secret", b"foreman-vault:v1:a")
            sealed = {"v": 1, "alg": "A256GCM", "key": "", "iv": b64(iv), "tag": b64(out[-16:]), "data": b64(out[:-16])}
            vault.store.set("a", json.dumps(sealed))
            with contextlib.suppress(VaultError):
                opened.append((size, vault.reveal("a")))
        self.assertEqual([(12, "secret")], opened)

    def test_the_tag_of_a_sealed_value_has_16_bytes(self):
        sealed = json.loads(NODE["sealed"])
        out = base64.b64decode(sealed["data"]) + base64.b64decode(sealed["tag"])
        store = MemoryVaultStore()
        vault = Vault(key=KEY, store=store)
        opened = []
        for size in range(1, 18):
            parts = {"data": out[:-size], "tag": out[-size:]}
            texts = {name: base64.b64encode(raw).decode("ascii") for name, raw in parts.items()}
            store.set(NODE["name"], json.dumps({**sealed, **texts}))
            with contextlib.suppress(VaultError):
                opened.append((size, vault.reveal(NODE["name"])))
        self.assertEqual([(16, NODE["secret"])], opened)

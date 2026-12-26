# frozen_string_literal: true

require "json"
require "openssl"

module Foreman
  module Harness
    class VaultError < StandardError; end

    # The sealed secrets in memory. A vault store has `get(name)`, `set(name, sealed)`,
    # `delete(name)` and `list`. The values are JSON text, never the secret.
    class MemoryVaultStore
      def initialize
        @values = {}
        @lock = Mutex.new
      end

      def get(name) = @lock.synchronize { @values[name] }
      def set(name, sealed) = @lock.synchronize { @values[name] = sealed }
      def delete(name) = @lock.synchronize { !@values.delete(name).nil? }
      def list = @lock.synchronize { @values.keys.sort }
    end

    # The secrets vault (ADR 0029, ADR 0131): AES-256-GCM with a random data key for each
    # secret. The host key (32 bytes) or the KMS hook of the host (`wrap(key)`, `unwrap(text)`)
    # wraps the data key. The name of the secret is the additional data, so a sealed value does
    # not open under another name. The format is the format of the Node vault.
    class Vault
      KEY_BYTES = 32
      # OpenSSL takes a shorter tag also, and a short tag is easy to guess.
      TAG_BYTES = 16
      DATA_KEY_AAD = "foreman-vault:data-key"

      # Wraps the data keys with a host key.
      class HostKey
        def initialize(key)
          raise VaultError, "The vault key must have #{KEY_BYTES} bytes." unless key.bytesize == KEY_BYTES

          @key = key.b
        end

        def wrap(data_key) = JSON.generate(Vault.seal(@key, data_key, DATA_KEY_AAD))

        def unwrap(text)
          parts = JSON.parse(text)
          raise VaultError, "The wrapped key is not valid." unless Vault.part?(parts)

          Vault.open(@key, parts, DATA_KEY_AAD)
        rescue JSON::ParserError
          raise VaultError, "The wrapped key is not valid."
        end
      end

      class << self
        def seal(key, plain, aad)
          cipher = OpenSSL::Cipher.new("aes-256-gcm").encrypt
          cipher.key = key
          iv = cipher.random_iv
          cipher.auth_data = aad
          data = cipher.update(plain) + cipher.final
          { "iv" => encode(iv), "tag" => encode(cipher.auth_tag),
            "data" => encode(data) }
        end

        def open(key, sealed, aad)
          tag = decode(sealed["tag"])
          raise ArgumentError, "The tag is short." unless tag.bytesize == TAG_BYTES

          cipher = OpenSSL::Cipher.new("aes-256-gcm").decrypt
          cipher.key = key
          cipher.iv = decode(sealed["iv"])
          cipher.auth_tag = tag
          cipher.auth_data = aad
          cipher.update(decode(sealed["data"])) + cipher.final
        rescue OpenSSL::Cipher::CipherError, ArgumentError
          raise VaultError, "The vault cannot open the secret: the key or the value is wrong."
        end

        def encode(bytes) = [bytes].pack("m0")

        # Strict base64, as Node writes it.
        def decode(text) = text.unpack1("m0")

        def part?(value) = value.is_a?(Hash) && %w[iv tag data].all? { |field| value[field].is_a?(String) }
      end

      attr_reader :store

      def initialize(key: nil, kms: nil, store: MemoryVaultStore.new, env: {})
        raise VaultError, "The vault needs a key or a KMS hook." if key.nil? && kms.nil?

        @wrapper = kms || HostKey.new(key)
        @store = store
        @env = env
      end

      # Encrypts and keeps a secret. It replaces a secret with the same name.
      def put(name, secret)
        data_key = OpenSSL::Random.random_bytes(KEY_BYTES)
        sealed = { "v" => 1, "alg" => "A256GCM", "key" => @wrapper.wrap(data_key) }
                 .merge(self.class.seal(data_key, secret.encode("UTF-8"), aad(name)))
        @store.set(name, JSON.generate(sealed))
      end

      # The secret, or nil when the vault does not have it. Only for the server.
      def reveal(name)
        text = @store.get(name)
        return nil if text.nil?

        sealed = parse(text)
        data_key = @wrapper.unwrap(sealed["key"])
        raise VaultError, "The data key is not valid." unless data_key.bytesize == KEY_BYTES

        self.class.open(data_key, sealed, aad(name)).force_encoding("UTF-8")
      end

      def delete(name) = @store.delete(name)

      # The secret of a credential reference: `vault:<name>` or `env:<NAME>`. Nil when there is no
      # such secret.
      def resolve(ref)
        scheme, name = ref.to_s.split(":", 2)
        return reveal(name) if scheme == "vault" && name
        return @env[name] if scheme == "env" && name

        raise VaultError, "The vault cannot resolve the reference #{ref}."
      end

      private

      def aad(name) = "foreman-vault:v1:#{name}"

      def parse(text)
        value = JSON.parse(text)
        unless self.class.part?(value) && value["v"] == 1 && value["alg"] == "A256GCM" && value["key"].is_a?(String)
          raise VaultError, "The sealed value is not valid."
        end

        value
      rescue JSON::ParserError
        raise VaultError, "The sealed value is not JSON."
      end
    end
  end
end

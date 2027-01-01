# frozen_string_literal: true

require_relative "test_helper"

class VaultTest < Minitest::Test
  H = Foreman::Harness
  NODE = JSON.parse(File.read(File.expand_path("fixtures/vault.json", __dir__)))
  KEY = NODE["key"].unpack1("m0")

  def test_opens_a_secret_that_the_node_vault_sealed
    store = H::MemoryVaultStore.new
    store.set(NODE["name"], NODE["sealed"])
    assert_equal NODE["secret"], H::Vault.new(key: KEY, store: store).reveal(NODE["name"])
  end

  def test_a_sealed_value_does_not_open_under_another_name_or_key
    store = H::MemoryVaultStore.new
    store.set("other", NODE["sealed"])
    assert_raises(H::VaultError) { H::Vault.new(key: KEY, store: store).reveal("other") }
    store.set(NODE["name"], NODE["sealed"])
    assert_raises(H::VaultError) { H::Vault.new(key: "x" * 32, store: store).reveal(NODE["name"]) }
  end

  def test_put_reveal_delete_and_resolve
    vault = H::Vault.new(key: KEY, env: { "OPENAI_KEY" => "sk-env" })
    vault.put("anthropic", "sk-1")
    refute_includes vault.store.get("anthropic"), "sk-1"
    assert_equal %w[v alg key iv tag data], JSON.parse(vault.store.get("anthropic")).keys
    assert_equal "sk-1", vault.resolve("vault:anthropic")
    assert_equal "sk-env", vault.resolve("env:OPENAI_KEY")
    assert_nil vault.resolve("env:NOPE")
    assert_raises(H::VaultError) { vault.resolve("kms:x") }
    assert vault.delete("anthropic")
    assert_nil vault.reveal("anthropic")
    assert_equal [], vault.store.list
  end

  def test_each_secret_and_each_data_key_has_a_new_iv
    vault = H::Vault.new(key: KEY)
    ivs = %w[a b].flat_map do |name|
      vault.put(name, "same")
      sealed = JSON.parse(vault.store.get(name))
      [sealed["iv"], JSON.parse(sealed["key"])["iv"]]
    end
    assert_equal([12] * 4, ivs.map { |iv| iv.unpack1("m0").bytesize })
    assert_equal 4, ivs.uniq.size
  end

  def test_a_kms_hook_wraps_the_data_key
    kms = Object.new
    def kms.wrap(key) = [key.reverse].pack("m0")
    def kms.unwrap(text) = text.unpack1("m0").reverse
    vault = H::Vault.new(kms: kms)
    vault.put("a", "secret")
    assert_equal "secret", vault.reveal("a")
  end

  def test_the_key_must_have_32_bytes
    assert_raises(H::VaultError) { H::Vault.new(key: "short") }
    assert_raises(H::VaultError) { H::Vault.new }
  end

  def test_a_short_tag_does_not_open_the_secret
    store = Foreman::Harness::MemoryVaultStore.new
    vault = Foreman::Harness::Vault.new(key: "k" * 32, store: store)
    vault.put("a", "secret")
    sealed = JSON.parse(store.get("a"))
    tag = sealed["tag"].unpack1("m0")
    [1, 4, 12, 15].each do |size|
      store.set("a", JSON.generate(sealed.merge("tag" => [tag[0, size]].pack("m0"))))
      assert_raises(Foreman::Harness::VaultError) { vault.reveal("a") }
    end
    store.set("a", JSON.generate(sealed))
    assert_equal "secret", vault.reveal("a")
  end
end

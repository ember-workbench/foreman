# frozen_string_literal: true

require_relative "test_helper"

# The built-in loop in the engine: a provider from the vault, and the hooks of the registry.
class RuntimeWiringTest < Minitest::Test
  include ForemanTest

  RECORDING = File.expand_path("../../../packages/provider-anthropic/recordings/text.sse", __dir__)

  def setup
    @posted = Queue.new
    @sent = []
    vault = Foreman::Harness::Vault.new(key: "k" * 32)
    vault.put("anthropic", "sk-rails")
    sent = @sent
    transport = lambda do |_url, headers, _body, &block|
      sent << headers["x-api-key"]
      File.read(RECORDING).each_char.each_slice(64) { |chunk| block.call(chunk.join) }
      200
    end
    posted = @posted
    deliver = lambda do |url, _headers, body|
      posted << [url, JSON.parse(body)]
      [200, "{}"]
    end
    reset_foreman do |config|
      config.vault = vault
      config.provider_for = nil
      config.webhooks = Foreman::Harness::Webhooks.new(allow: ["hooks.test"], secret: "s",
                                                       resolver: ->(_) { ["93.184.216.34"] }, transport: deliver)
    end
    Foreman::Rails.install_dovetail
    Foreman::Harness::HttpProvider.singleton_class.alias_method(:original_provider_for, :provider_for)
    Foreman::Harness::HttpProvider.define_singleton_method(:provider_for) { |v| original_provider_for(v, transport: transport) }
  end

  def teardown
    Foreman::Rails.runtime.shutdown
    Foreman::Harness::HttpProvider.singleton_class.alias_method(:provider_for, :original_provider_for)
  end

  def test_an_agent_turn_runs_with_the_key_of_the_vault_and_the_hooks_get_the_events
    create("hook", { "name" => "done", "event" => "machine", "url" => "https://hooks.test/done" })
    provider = create("provider", { "name" => "claude", "kind" => "anthropic", "credentialRef" => "vault:anthropic" })[2]
    agent = request("POST", "/foreman/agents", body: { "data" => {
                      "type" => "agent", "attributes" => { "name" => "helper", "kind" => "loop", "model" => "claude-sonnet-4-5" },
                      "relationships" => { "provider" => { "data" => { "type" => "provider", "id" => provider["data"]["id"] } } }
                    } })[2]
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    status, _, turn = request("POST", "/foreman/turns", body: { "data" => {
                                "type" => "turn", "attributes" => { "author" => "agent", "authorId" => agent["data"]["id"] },
                                "relationships" => { "session" => { "data" => { "type" => "session", "id" => session } } }
                              } })
    assert_equal 201, status
    Foreman::Rails.runtime.wait
    done = request("GET", "/foreman/turns/#{turn['data']['id']}")[2]["data"]["attributes"]
    assert_equal "done", done["state"]
    assert_equal ["sk-rails"], @sent
    assert_equal(["https://hooks.test/done", "machine"],
                 @posted.pop(timeout: 5).then { |url, body| [url, body["event"]["type"]] })
  end
end

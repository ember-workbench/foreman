# frozen_string_literal: true

require_relative "test_helper"

class WebhooksTest < Minitest::Test
  H = Foreman::Harness
  NOW = 1_764_800_000

  def setup
    @calls = []
    @answer = [200, '{"ok":true}']
  end

  def webhooks(**)
    transport = lambda do |url, headers, body|
      @calls << { url: url, headers: headers, body: body }
      @answer
    end
    H::Webhooks.new(allow: ["tools.example.com", "*.hooks.test", "127.0.0.1"], secret: "s3cret", transport: transport,
                    clock: -> { NOW }, resolver: ->(_host) { ["93.184.216.34"] }, **)
  end

  # ADR 0108: a host on the allow list that resolves to a private address is refused.
  def test_a_call_refuses_a_host_that_resolves_to_a_private_address
    ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1",
     "0.0.0.0"].each do |address|
      error = assert_raises(H::WebhookError) do
        webhooks(resolver: ->(_) { ["93.184.216.34", address] }).call("https://tools.example.com/x", {})
      end
      assert_match(/private, loopback or link-local/, error.message)
    end
    assert_empty @calls
  end

  def test_a_call_refuses_a_private_ip_literal_and_a_host_that_does_not_resolve
    assert_raises(H::WebhookError) { webhooks.call("https://127.0.0.1/x", {}) }
    error = assert_raises(H::WebhookError) { webhooks(resolver: ->(_) { [] }).call("https://tools.example.com/x", {}) }
    assert_match(/does not resolve/, error.message)
    assert_empty @calls
  end

  def test_allow_private_lets_a_local_webhook_through
    webhooks(allow_private: true, resolver: ->(_) { ["127.0.0.1"] }).call("https://tools.example.com/x", {})
    assert_equal 1, @calls.length
  end

  def test_a_call_is_a_signed_post_of_json
    assert_equal({ "ok" => true }, webhooks.call("https://tools.example.com/run", { "a" => 1 }))
    call = @calls.first
    assert_equal '{"a":1}', call[:body]
    assert_equal "application/json", call[:headers]["content-type"]
    signature = call[:headers]["foreman-signature"]
    assert_match(/\At=#{NOW},v1=\h{64}\z/o, signature)
    assert H::Webhooks.verify("s3cret", signature, call[:body], now: NOW + 300)
    refute H::Webhooks.verify("s3cret", signature, call[:body], now: NOW + 301)
    refute H::Webhooks.verify("other", signature, call[:body], now: NOW)
    refute H::Webhooks.verify("s3cret", signature, '{"a":2}', now: NOW)
  end

  def test_the_signature_is_the_signature_of_node
    # signWebhook("s3cret", 1764800000000, '{"a":1}') in @foreman-ts/server.
    expected = OpenSSL::HMAC.hexdigest("SHA256", "s3cret", "#{NOW}.{\"a\":1}")
    assert_equal "t=#{NOW},v1=#{expected}", H::Webhooks.sign("s3cret", NOW, '{"a":1}')
  end

  def test_the_allow_list_and_the_url_rules_stop_ssrf
    hooks = webhooks
    ["https://evil.test/x", "https://169.254.169.254/latest", "http://tools.example.com/x",
     "https://user:pw@tools.example.com/x", "https://tools.example.com.evil.test/x", "https://hooks.test/x",
     "not a url", "file:///etc/passwd"].each do |url|
      assert_raises(H::WebhookError, url) { hooks.call(url, {}) }
    end
    assert_empty @calls
    hooks.call("https://a.b.hooks.test/x", {})
    webhooks(allow_http: true).call("http://tools.example.com/x", {})
    assert_equal 2, @calls.length
  end

  def test_the_answer_must_be_2xx_json_of_1_mib_or_less
    @answer = [302, ""]
    assert_raises(H::WebhookError) { webhooks.call("https://tools.example.com/x", {}) }
    @answer = [200, "nope"]
    assert_raises(H::WebhookError) { webhooks.call("https://tools.example.com/x", {}) }
    @answer = [200, "\"#{'x' * (1024 * 1024)}\""]
    assert_raises(H::WebhookError) { webhooks.call("https://tools.example.com/x", {}) }
  end

  def test_hooks_send_each_matching_event_to_each_enabled_hook
    resources = H::Resources.new
    hook = lambda do |name, event, enabled = true|
      resources.insert("hook", { "attributes" => { "name" => name, "event" => event, "url" => "https://tools.example.com/#{name}",
                                                   "enabled" => enabled } })
    end
    hook.call("all", "*")
    hook.call("done", "notification.run-done")
    hook.call("machines", "machine")
    hook.call("off", "*", false)
    errors = []
    hooks = H::Hooks.new(resources: resources, webhooks: webhooks, spawn: ->(&work) { work.call },
                         on_error: ->(error) { errors << error })
    hooks.dispatch({ "type" => "notification", "kind" => "run-done", "title" => "Done" })
    assert_equal(%w[all done], @calls.map { |call| call[:url].split("/").last })
    assert_equal({ "hook" => "all", "event" => { "type" => "notification", "kind" => "run-done", "title" => "Done" } },
                 JSON.parse(@calls.first[:body]))
    @answer = [500, ""]
    hooks.dispatch({ "type" => "machine" })
    assert_equal 2, errors.length
  end

  # A store that counts its lists of hooks.
  class CountingStore < H::MemoryStore
    attr_reader :hook_lists

    def initialize
      super
      @hook_lists = 0
    end

    def list(type)
      @hook_lists += 1 if type == "hook"
      super
    end
  end

  def test_hooks_do_not_list_the_hooks_for_each_token_and_see_a_changed_hook
    store = CountingStore.new
    resources = H::Resources.new(store: store)
    hooks = H::Hooks.new(resources: resources, webhooks: webhooks, spawn: ->(&work) { work.call })
    50.times { |index| hooks.dispatch({ "type" => "token.delta", "text" => index.to_s }) }
    assert_operator store.hook_lists, :<=, 1
    hook = resources.insert("hook", { "attributes" => { "name" => "deltas", "event" => "token.delta",
                                                        "url" => "https://tools.example.com/deltas" } })
    hooks.dispatch({ "type" => "token.delta", "text" => "x" })
    assert_equal 1, @calls.length
    resources.patch("hook", hook["id"], { "enabled" => false })
    hooks.dispatch({ "type" => "token.delta", "text" => "y" })
    assert_equal 1, @calls.length
  end

  # Serves one raw HTTP answer on a local port, and gives the URL.
  def serve_once(*pieces)
    server = TCPServer.new("127.0.0.1", 0)
    thread = Thread.new do
      client = server.accept
      loop { break if client.gets.to_s.strip.empty? }
      pieces.each do |piece|
        client.write(piece)
        client.flush
        sleep 0.1
      end
      client.close
    end
    yield "http://127.0.0.1:#{server.addr[1]}/hook"
  ensure
    thread&.join(5)
    server&.close
  end

  def test_the_default_transport_gives_the_status_and_the_body
    raw = "HTTP/1.1 202 Accepted\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789"
    serve_once(raw) do |url|
      assert_equal [202, "0123456789"], H::Webhooks.http.call(url, { "content-type" => "application/json" }, "{}")
    end
  end

  def test_the_default_transport_stops_reading_after_the_limit
    head = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n"
    serve_once(head, "0123", "4567", "89") do |url|
      status, text = H::Webhooks.http(limit: 4).call(url, {}, "{}")
      assert_equal 200, status
      assert_equal "01234567", text
    end
  end

  def test_the_default_transport_raises_a_webhook_error_when_the_call_fails
    server = TCPServer.new("127.0.0.1", 0)
    port = server.addr[1]
    server.close
    error = assert_raises(H::WebhookError) { H::Webhooks.http(timeout: 1).call("http://127.0.0.1:#{port}/", {}, "{}") }
    assert_match(/\AThe webhook call failed: /, error.message)
  end

  def test_hooks_that_cannot_be_listed_do_not_stop_the_event
    errors = []
    resources = H::Resources.new
    resources.define_singleton_method(:list) { |*| raise "No database." }
    hooks = H::Hooks.new(resources: resources, webhooks: webhooks, spawn: ->(&work) { work.call },
                         on_error: ->(e) { errors << e.message })
    hooks.dispatch({ "type" => "error" })
    H::Hooks.new(resources: resources, webhooks: webhooks).dispatch({ "type" => "error" })
    assert_equal ["No database."], errors
    assert_empty @calls
  end
end

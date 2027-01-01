# frozen_string_literal: true

require_relative "test_helper"

class ProvidersTest < Minitest::Test
  H = Foreman::Harness
  RECORDINGS = File.expand_path("../../../packages", __dir__)

  # A transport that answers each request with a recording, in chunks of 7 bytes, and keeps
  # the request.
  def recorded(file, status: 200)
    text = File.read(File.join(RECORDINGS, file))
    @requests = []
    lambda do |url, headers, body, &block|
      @requests << { url: url, headers: headers, body: JSON.parse(body) }
      text.scan(/.{1,7}/m).each(&block)
      status
    end
  end

  REQUEST = { "model" => "m", "system" => "Be brief.",
              "messages" => [{ "role" => "user", "parts" => [{ "type" => "text", "text" => "Weather?" }] }],
              "tools" => [{ "name" => "weather", "description" => "The weather.",
                            "inputSchema" => { "type" => "object" } }] }.freeze

  def test_anthropic_reads_thinking_text_and_tool_calls
    provider = H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/tool-use.sse"))
    deltas = []
    response = provider.chat(REQUEST, H::CancelSignal.new) { |text| deltas << text }
    assert_equal [{ "type" => "thinking", "text" => "The user wants the weather.", "signature" => "EqQBCgIYAhIM" },
                  { "type" => "text", "text" => "I will check." },
                  { "type" => "tool-use", "id" => "toolu_01A", "name" => "weather",
                    "arguments" => { "city" => "Halifax", "units" => ["c"] } },
                  { "type" => "tool-use", "id" => "toolu_01B", "name" => "time", "arguments" => {} }], response["parts"]
    assert_equal "tool_use", response["stopReason"]
    assert_equal({ "inputTokens" => 400, "outputTokens" => 89, "cacheReadTokens" => 0, "cacheWriteTokens" => 0 },
                 response["usage"])
    assert_equal ["I will check."], deltas
    request = @requests.first
    assert_equal "https://api.anthropic.com/v1/messages", request[:url]
    assert_equal "k", request[:headers]["x-api-key"]
    assert_equal({ "model" => "m", "system" => "Be brief.", "max_tokens" => 4096, "stream" => true,
                   "messages" => [{ "role" => "user", "content" => [{ "type" => "text", "text" => "Weather?" }] }],
                   "tools" => [{ "name" => "weather", "description" => "The weather.",
                                 "input_schema" => { "type" => "object" } }] }, request[:body])
  end

  def test_anthropic_sends_the_history_of_tool_calls_and_thinking
    provider = H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/text.sse"))
    messages = [
      { "role" => "assistant", "parts" => [{ "type" => "thinking", "text" => "t", "signature" => "s" },
                                           { "type" => "tool-use", "id" => "u1", "name" => "time", "arguments" => {} }] },
      { "role" => "user", "parts" => [{ "type" => "tool-result", "toolCall" => "u1", "result" => "noon", "error" => nil }] }
    ]
    provider.chat(REQUEST.merge("messages" => messages), H::CancelSignal.new)
    assert_equal [{ "role" => "assistant", "content" => [{ "type" => "thinking", "thinking" => "t", "signature" => "s" },
                                                         { "type" => "tool_use", "id" => "u1", "name" => "time",
                                                           "input" => {} }] },
                  { "role" => "user", "content" => [{ "type" => "tool_result", "tool_use_id" => "u1", "content" => "\"noon\"",
                                                      "is_error" => false }] }], @requests.first[:body]["messages"]
  end

  def test_anthropic_errors
    provider = H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/overloaded.sse"))
    assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
    provider = H::AnthropicProvider.new(api_key: "k",
                                        transport: recorded("provider-anthropic/recordings/rate-limit.json", status: 429))
    error = assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
    assert_equal 429, error.status
    assert_match(/rate limit/, error.message)
  end

  def test_a_cancel_stops_the_stream
    cancel = H::CancelSignal.new
    cancel.cancel!
    provider = H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/text.sse"))
    assert_raises(H::Cancelled) { provider.chat(REQUEST, cancel) }
  end

  def test_openai_reads_text_and_tool_calls
    provider = H::OpenAIProvider.new(api_key: "k", base_url: "https://example.test/v1",
                                     transport: recorded("provider-openai/recordings/tool-calls.sse"))
    response = provider.chat(REQUEST, H::CancelSignal.new)
    assert_equal [{ "type" => "tool-use", "id" => "call_abc", "name" => "weather", "arguments" => { "city" => "Halifax" } },
                  { "type" => "tool-use", "id" => "call_def", "name" => "time", "arguments" => {} }], response["parts"]
    assert_equal "tool_calls", response["stopReason"]
    assert_equal 300, response["usage"]["inputTokens"]
    request = @requests.first
    assert_equal "https://example.test/v1/chat/completions", request[:url]
    assert_equal "Bearer k", request[:headers]["authorization"]
    assert_equal [{ "role" => "system", "content" => "Be brief." }, { "role" => "user", "content" => "Weather?" }],
                 request[:body]["messages"]
    weather = { "name" => "weather", "description" => "The weather.", "parameters" => { "type" => "object" } }
    assert_equal [{ "type" => "function", "function" => weather }], request[:body]["tools"]

    deltas = []
    text = H::OpenAIProvider.new(api_key: "k", transport: recorded("provider-openai/recordings/text.sse"))
                            .chat(REQUEST, H::CancelSignal.new) { |delta| deltas << delta }
    assert_equal [{ "type" => "text", "text" => deltas.join }], text["parts"]
    refute_empty deltas
  end

  def test_openai_sends_the_history_of_tool_calls
    provider = H::OpenAIProvider.new(api_key: "k", transport: recorded("provider-openai/recordings/text.sse"))
    messages = [
      { "role" => "assistant", "parts" => [{ "type" => "tool-use", "id" => "u1", "name" => "time", "arguments" => {} }] },
      { "role" => "user", "parts" => [{ "type" => "tool-result", "toolCall" => "u1", "result" => "noon", "error" => nil }] }
    ]
    provider.chat(REQUEST.merge("messages" => messages, "system" => nil), H::CancelSignal.new)
    assert_equal [{ "role" => "assistant", "content" => nil,
                    "tool_calls" => [{ "id" => "u1", "type" => "function",
                                       "function" => { "name" => "time", "arguments" => "{}" } }] },
                  { "role" => "tool", "tool_call_id" => "u1", "content" => "\"noon\"" }], @requests.first[:body]["messages"]
  end

  def test_openai_error_in_the_stream
    provider = H::OpenAIProvider.new(api_key: "k", transport: recorded("provider-openai/recordings/error-midstream.sse"))
    assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
  end

  def test_provider_for_builds_a_provider_from_the_resource_and_the_vault
    vault = H::Vault.new(key: "k" * 32)
    vault.put("anthropic", "sk-a")
    provider_for = H::HttpProvider.provider_for(vault)
    anthropic = { "attributes" => { "kind" => "anthropic", "baseUrl" => nil, "credentialRef" => "vault:anthropic" } }
    assert_instance_of H::AnthropicProvider, provider_for.call({}, anthropic)
    assert_equal "sk-a", provider_for.call({}, anthropic).instance_variable_get(:@api_key)
    ollama = { "attributes" => { "kind" => "ollama", "baseUrl" => nil, "credentialRef" => nil } }
    assert_equal "http://localhost:11434/v1", provider_for.call({}, ollama).instance_variable_get(:@base_url)
    assert_raises(H::ProviderError) { provider_for.call({}, nil) }
    assert_raises(H::ProviderError) { provider_for.call({}, { "attributes" => { "kind" => "webllm" } }) }
  end

  # A transport that sends the first part of a recording: the text before `mark`.
  def cut(file, mark)
    text = File.read(File.join(RECORDINGS, file))
    lambda do |*_, &block|
      block.call(text[0...text.index(mark)])
      200
    end
  end

  def test_a_stream_that_ends_early_is_an_error
    [[H::AnthropicProvider, cut("provider-anthropic/recordings/tool-use.sse", "event: message_delta")],
     [H::OpenAIProvider, cut("provider-openai/recordings/tool-calls.sse", /^.*finish_reason":"tool_calls/)]]
      .each do |type, transport|
      provider = type.new(api_key: "k", transport: transport)
      error = assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
      assert_equal "The provider ended the answer too early.", error.message
    end
  end

  def events(*bodies) = ->(*_, &block) { bodies.each { |body| block.call("data: #{body}\n\n") } && 200 }

  def test_tool_arguments_that_are_not_an_object_are_an_error
    ['{\"city\":', "[1]", "4"].each do |arguments|
      call = %({"index":0,"id":"c","function":{"name":"time","arguments":"#{arguments}"}})
      openai = events(%({"choices":[{"delta":{"tool_calls":[#{call}]},"finish_reason":"length"}]}))
      tool_use = '{"type":"tool_use","id":"c","name":"time","input":{}}'
      delta = %({"type":"input_json_delta","partial_json":"#{arguments}"})
      anthropic = events(%({"type":"content_block_start","index":0,"content_block":#{tool_use}}),
                         %({"type":"content_block_delta","index":0,"delta":#{delta}}),
                         '{"type":"message_stop"}')
      [[H::OpenAIProvider, openai], [H::AnthropicProvider, anthropic]].each do |type, transport|
        provider = type.new(api_key: "k", transport: transport)
        error = assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
        assert_equal "The arguments of the tool time are not a JSON object.", error.message
      end
    end
  end

  # The answer of the Anthropic provider for the pieces of the input of a tool call, and its stop reason.
  def anthropic_call(pieces, reason, more: [])
    start = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "time", input: {} } }
    deltas = pieces.map do |piece|
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: piece } }
    end
    stop = [{ type: "content_block_stop", index: 0 }, *more, { type: "message_delta", delta: { stop_reason: reason } },
            { type: "message_stop" }]
    transport = events(*[start, *deltas, *stop].map { |event| JSON.generate(event) })
    H::AnthropicProvider.new(api_key: "k", transport: transport).chat(REQUEST, H::CancelSignal.new)["parts"][0]["arguments"]
  end

  def openai_call(arguments, reason)
    call = { index: 0, id: "c", function: { name: "time", arguments: arguments } }
    chunks = [{ choices: [{ delta: { tool_calls: [call] } }] }, { choices: [{ delta: {}, finish_reason: reason }] }]
    transport = events(*chunks.map { |chunk| JSON.generate(chunk) }, "[DONE]")
    H::OpenAIProvider.new(api_key: "k", transport: transport).chat(REQUEST, H::CancelSignal.new)["parts"][0]["arguments"]
  end

  def test_a_call_with_no_arguments_in_an_answer_that_can_be_cut_is_an_error
    message = "The answer stopped before the arguments of the tool time."
    ["max_tokens", "model_context_window_exceeded", "refusal", "stop_sequence", "new", nil].each do |reason|
      [[], [""], [" "]].each do |pieces|
        error = assert_raises(H::ProviderError, "anthropic #{reason.inspect} #{pieces}") { anthropic_call(pieces, reason) }
        assert_equal message, error.message
      end
    end
    ["length", "content_filter", "error", "abort", "new", nil].each do |reason|
      ["", " "].each do |arguments|
        error = assert_raises(H::ProviderError, "openai #{reason.inspect}") { openai_call(arguments, reason) }
        assert_equal message, error.message
      end
    end
  end

  def test_the_arguments_of_a_whole_call_stay
    %w[tool_use end_turn pause_turn].each { |reason| assert_equal({}, anthropic_call([], reason)) }
    %w[stop tool_calls function_call eos].each { |reason| assert_equal({}, openai_call("", reason)) }
    assert_equal({ "a" => 1 }, anthropic_call(['{"a"', ": 1}"], "max_tokens"))
    assert_equal({ "a" => 1 }, openai_call('{"a": 1}', "length"))
    # A block that has another one after it is whole.
    more = [{ type: "content_block_start", index: 1, content_block: { type: "text", text: +"" } }]
    assert_equal({}, anthropic_call([], "max_tokens", more: more))
  end

  def failing(body)
    lambda do |*_, &block|
      block.call(body)
      500
    end
  end

  def test_the_message_of_each_kind_of_error_body
    { '[{"error":{"message":"Bad key"}}]' => "Bad key", "Caf\xE9 is down".b => "Caf\uFFFD is down", "[]" => "[]",
      '{"error":"down"}' => '{"error":"down"}', '"down"' => '"down"' }.each do |body, message|
      provider = H::OpenAIProvider.new(api_key: "k", transport: failing(body))
      error = assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
      assert_equal [message, 500], [error.message, error.status]
      JSON.generate(error.message)
    end
    provider = H::OpenAIProvider.new(api_key: "k", transport: events('{"error":"The model is gone."}'))
    error = assert_raises(H::ProviderError) { provider.chat(REQUEST, H::CancelSignal.new) }
    assert_includes error.message, "The model is gone."
  end

  def test_a_request_with_no_system_and_no_tools_leaves_them_out
    request = { "model" => "m", "messages" => [] }
    H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/text.sse"))
                        .chat(request, H::CancelSignal.new)
    assert_equal %w[max_tokens messages model stream], @requests.first[:body].keys.sort
    H::OpenAIProvider.new(api_key: nil, transport: recorded("provider-openai/recordings/text.sse"))
                     .chat(request, H::CancelSignal.new)
    assert_equal %w[messages model stream stream_options], @requests.first[:body].keys.sort
    refute @requests.first[:headers].key?("authorization")
  end

  def test_the_model_sees_the_error_of_a_tool
    part = { "type" => "tool-result", "toolCall" => "u1", "result" => nil, "error" => "No disk" }
    messages = [{ "role" => "user", "parts" => [part] }]
    H::AnthropicProvider.new(api_key: "k", transport: recorded("provider-anthropic/recordings/text.sse"))
                        .chat(REQUEST.merge("messages" => messages), H::CancelSignal.new)
    assert_equal [{ "type" => "tool_result", "tool_use_id" => "u1", "content" => "Error: No disk", "is_error" => true }],
                 @requests.first[:body]["messages"][0]["content"]
  end

  def test_anthropic_takes_the_input_of_the_first_event_and_the_error_of_the_stream
    tool_use = '{"type":"tool_use","id":"c","name":"time","input":{"zone":"AST"}}'
    start = %({"type":"content_block_start","index":0,"content_block":#{tool_use}})
    chat = ->(*bodies) { H::AnthropicProvider.new(api_key: "k", transport: events(*bodies)).chat(REQUEST, H::CancelSignal.new) }
    assert_equal({ "zone" => "AST" }, chat.call(start, '{"type":"message_stop"}')["parts"][0]["arguments"])
    error = assert_raises(H::ProviderError) { chat.call(start, '{"type":"error","error":{"message":"Overloaded"}}') }
    assert_equal "Overloaded", error.message
    usage = chat.call('{"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":2}}}',
                      '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{}}')["usage"]
    assert_equal [3, 2], usage.values_at("inputTokens", "outputTokens")
  end

  def test_openai_takes_events_in_any_order
    transport = events('{"usage":{"prompt_tokens":4}}', '{"choices":[{"finish_reason":"stop"}]}',
                       '{"choices":[{"delta":{"content":"Hi"}}]}')
    provider = H::OpenAIProvider.new(api_key: "k", transport: transport)
    response = provider.chat(REQUEST, H::CancelSignal.new)
    assert_equal ["stop", 4, [{ "type" => "text", "text" => "Hi" }]],
                 [response["stopReason"], response["usage"]["inputTokens"], response["parts"]]
  end

  def test_provider_for_builds_an_openai_provider
    provider_for = H::HttpProvider.provider_for(H::Vault.new(key: "k" * 32))
    %w[openai openai-compatible].each do |kind|
      provider = provider_for.call({}, { "attributes" => { "kind" => kind, "baseUrl" => "https://a.test/v1/" } })
      assert_equal "https://a.test/v1", provider.instance_variable_get(:@base_url)
    end
  end
end

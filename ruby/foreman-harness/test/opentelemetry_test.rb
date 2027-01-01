# frozen_string_literal: true

require_relative "test_helper"
require "opentelemetry/sdk"
require "rack/mock"

# The spans with the real OpenTelemetry API and SDK (ADR 0065, ADR 0134): an exporter in
# memory gets the server span of a request and the agent, model and tool spans of a turn.
class OpenTelemetryTest < Minitest::Test
  H = Foreman::Harness

  class Provider
    def initialize = @calls = 0

    def chat(_request, _cancel)
      @calls += 1
      parts = @calls == 1 ? [{ "type" => "tool-use", "id" => "u1", "name" => "echo", "arguments" => {} }] : []
      { "parts" => parts, "stopReason" => "end_turn",
        "usage" => { "inputTokens" => 7, "outputTokens" => 3, "cacheReadTokens" => 0, "cacheWriteTokens" => 0 } }
    end
  end

  def setup
    @exporter = OpenTelemetry::SDK::Trace::Export::InMemorySpanExporter.new
    provider = OpenTelemetry::SDK::Trace::TracerProvider.new
    provider.add_span_processor(OpenTelemetry::SDK::Trace::Export::SimpleSpanProcessor.new(@exporter))
    tracer = provider.tracer("foreman-harness")
    resources = H::Resources.new
    runtime = H::Runtime.new(resources: resources, provider_for: ->(*) { Provider.new }, tracer: tracer,
                             tools: { "echo" => ->(_) { "ok" } }, spawn: ->(&work) { work.call })
    @app = H::Api.new(resources: resources, authenticate: ->(_) { { "id" => "u1" } }, runtime: runtime, tracer: tracer)
    @resources = resources
  end

  def post(path, body)
    env = { "CONTENT_TYPE" => "application/vnd.api+json", "HTTP_AUTHORIZATION" => "Bearer t", input: JSON.generate(body) }
    JSON.parse(Rack::MockRequest.new(Rack::URLMap.new("/foreman" => @app)).request("POST", path, env).body)
  end

  def test_a_turn_makes_the_server_agent_model_and_tool_spans
    tool = @resources.insert("tool", { "attributes" => { "name" => "echo", "approval" => "auto" } })
    agent = @resources.insert("agent", { "attributes" => { "name" => "helper", "kind" => "loop", "model" => "m1" },
                                         "relationships" => { "tools" => { "data" => [{ "type" => "tool",
                                                                                        "id" => tool["id"] }] } } })
    session = @resources.insert("session", { "attributes" => { "mode" => "strict" } })
    post("/foreman/turns", { "data" => { "type" => "turn", "attributes" => { "author" => "agent", "authorId" => agent["id"] },
                                         "relationships" => { "session" => { "data" => { "type" => "session",
                                                                                         "id" => session["id"] } } } } })
    spans = @exporter.finished_spans.to_h { |span| [span.name, span] }
    assert_equal ["chat m1", "execute_tool echo", "invoke_agent helper", "POST /foreman/turns"].sort, spans.keys.sort
    assert_equal :server, spans["POST /foreman/turns"].kind
    assert_equal 201, spans["POST /foreman/turns"].attributes["http.response.status_code"]
    assert_equal :client, spans["chat m1"].kind
    assert_equal 7, spans["chat m1"].attributes["gen_ai.usage.input_tokens"]
    assert_equal "done", spans["invoke_agent helper"].attributes["foreman.turn.state"]
    assert_equal "echo", spans["execute_tool echo"].attributes["gen_ai.tool.name"]
    agent_span = spans["invoke_agent helper"]
    assert_equal agent_span.span_id, spans["chat m1"].parent_span_id
    assert_equal agent_span.span_id, spans["execute_tool echo"].parent_span_id
  end
end

# frozen_string_literal: true

require_relative "test_helper"

# The event fixtures of the conformance suite: parse_event accepts each valid event as it is,
# and refuses each invalid input at its path (docs/protocol.md, section 2).
class EventsTest < Minitest::Test
  E = Foreman::Harness::Events

  fixture("events")["valid"].each do |row|
    define_method("test_accepts #{row['name']}") do
      result = E.parse_event(row["event"])
      assert result[:ok], result[:error].inspect
      assert_equal row["event"], result[:event]
    end
  end

  fixture("events")["invalid"].each do |row|
    define_method("test_refuses #{row['name']}") do
      result = E.parse_event(row["input"])
      refute result[:ok], row["name"]
      assert_equal row["path"], result[:error][:path]
    end
  end

  def event(fields = {})
    { "v" => 1, "session" => "s1", "seq" => 0, "at" => "2026-12-03T10:00:00.000Z" }.merge(fields)
  end

  def test_accepts_json_text
    text = JSON.generate(event("type" => "error", "code" => "x", "message" => "y"))
    assert_equal "error", E.parse_event(text)[:event]["type"]
  end

  def test_keeps_only_the_fields_of_the_protocol
    result = E.parse_event(event("type" => "error", "code" => "x", "message" => "y", "extra" => 1))
    refute result[:event].key?("extra")
  end

  def test_checks_the_side_that_sent_the_event
    delta = event("type" => "token.delta", "turn" => "t", "message" => "m", "text" => "x")
    result = { "type" => "tool.result", "toolCall" => "c1", "ok" => true, "result" => nil }
    assert_equal "type", E.parse_event(delta, from: :client)[:error][:path]
    assert_equal "type", E.parse_event(event(result), from: :server)[:error][:path]
    assert E.parse_event(event(result), from: :client)[:ok]
  end

  def test_a_tool_result_with_ok_needs_a_result
    result = E.parse_event(event("type" => "tool.result", "toolCall" => "c1", "ok" => true))
    assert_equal "result", result[:error][:path]
  end

  def test_refuses_an_event_that_is_too_large
    big = event("type" => "token.delta", "turn" => "t", "message" => "m", "text" => "x" * 2000)
    result = E.parse_event(JSON.generate(big), limits: { max_event_bytes: 1000 })
    assert_equal "too-large", result[:error][:code]
    assert_equal "too-large", E.parse_event(big, limits: { max_event_bytes: 1000 })[:error][:code]
  end

  def test_refuses_json_that_is_nested_too_deep
    deep = (1..40).reduce("x") { |value, _| [value] }
    result = E.parse_event(event("type" => "tool.result", "toolCall" => "c1", "ok" => true, "result" => deep))
    assert_equal "invalid-event", result[:error][:code]
    assert_match(/\Aresult(\[0\])+\z/, result[:error][:path])
  end

  def test_refuses_a_name_that_is_too_long
    result = E.parse_event(event("type" => "error", "code" => "c" * 257, "message" => "y"))
    assert_equal "code", result[:error][:path]
  end

  def test_refuses_a_value_that_is_not_json_data
    result = E.parse_event(event("type" => "tool.result", "toolCall" => "c1", "ok" => true, "result" => Float::NAN))
    assert_equal "result", result[:error][:path]
  end

  def test_refuses_a_wrong_count_of_arguments
    result = E.parse_event(event("type" => "machine", "machine" => "tool-call", "id" => "c",
                                 "event" => "deny", "args" => %w[a b]))
    assert_equal "args", result[:error][:path]
    assert_match(/deny takes 0 to 1 arguments, not 2/, result[:error][:message])
  end

  def test_the_problems_of_the_arguments_of_a_machine_event
    check = Foreman::Harness::Events.method(:check_machine_event)
    [["session", "submit", [["a"]], nil], ["session", "submit", [[]], "args[0] must be a list of one or more names"],
     ["session", "submit", [["a", ""]], "args[0] must be a list of one or more names"],
     ["session", "submit", ["a"], "args[0] must be a list of one or more names"],
     ["session", "setMode", ["chaos"], "args[0] must be one of strict, round-robin, moderator, handoff"],
     ["session", "claim", [""], "args[0] must be a name"], ["session", "claim", ["x" * 257], "args[0] must be a name"],
     ["session", "claim", [4], "args[0] must be a name"], ["session", "claim", [], "claim takes 1 arguments, not 0"],
     ["tool-call", "deny", %w[a b], "deny takes 0 to 1 arguments, not 2"], ["tool-call", "deny", [""], "args[0] must be a name"],
     ["tool-call", "deny", [], nil], ["turn", "fail", [4], "args[0] must be a string"], ["turn", "fail", [""], nil],
     ["turn", "jump", [], "turn has no event jump"]].each do |machine, event, args, problem|
      problem.nil? ? assert_nil(check.call(machine, event, args)) : assert_equal(problem, check.call(machine, event, args))
    end
  end

  def parse(fields, **options)
    event = { "v" => 1, "session" => "s", "seq" => 0, "at" => "2026-12-04T10:00:00Z" }.merge(fields)
    Foreman::Harness::Events.parse_event(options.delete(:text) ? JSON.generate(event) : event, **options)
  end

  def test_the_path_and_the_code_of_a_problem
    result = { "type" => "tool.result", "toolCall" => "c", "ok" => true }
    failure = { "type" => "tool.result", "toolCall" => "c", "ok" => false }
    [[{ "type" => "machine", "machine" => "turn", "id" => "t", "event" => "jump", "args" => [] }, "event"],
     [{ "type" => "machine", "machine" => "turn", "id" => "t", "event" => "finish", "args" => [1] }, "args"],
     [{ "type" => "machine", "machine" => "turn", "id" => "t", "event" => "fail", "args" => [1] }, "args[0]"],
     [{ "type" => "token.delta", "turn" => "t", "message" => "m", "text" => 4 }, "text"],
     [{ "type" => "tool.call", "toolCall" => "c", "turn" => "t", "name" => "n",
        "arguments" => { "a" => [{ "b" => Float::NAN }] } },
      "arguments.a[0].b"],
     [result.merge("result" => { 4 => 1 }), "result"], [result, "result"], [failure, "error"],
     [failure.merge("error" => { "message" => 4 }), "error.message"], [result.merge("at" => 4), "at"],
     [result.merge("at" => "2026-12-04"), "at"], [result.merge("seq" => 2**53), "seq"],
     [result.merge("seq" => -1), "seq"], [{ "type" => "jump" }, "type"]].each do |fields, path|
      assert_equal([false, path], parse(fields).then { |parsed| [parsed[:ok], parsed.dig(:error, :path)] })
    end
    assert parse(result.merge("result" => nil, "seq" => (2**53) - 1))[:ok]
  end

  def test_the_size_limit_of_text_and_of_a_value
    fields = { "type" => "error", "code" => "c", "message" => "x" * 100 }
    [true, false].each do |text|
      assert parse(fields, text: text, limits: { max_event_bytes: 400 })[:ok]
      assert_equal "too-large", parse(fields, text: text, limits: { max_event_bytes: 60 })[:error][:code]
    end
    assert_equal "is not JSON", Foreman::Harness::Events.parse_event("{")[:error][:message]
  end
end

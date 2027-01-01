# frozen_string_literal: true

require_relative "test_helper"

class SchemaTest < Minitest::Test
  S = Foreman::Harness::Schema
  ResourceError = Foreman::Harness::ResourceError

  def refused(code, pointer, &)
    error = assert_raises(ResourceError, &)
    assert_equal code, error.code
    pointer.nil? ? assert_nil(error.pointer) : assert_equal(pointer, error.pointer)
    error
  end

  def test_the_copy_of_the_schemas_is_current
    api = JSON.parse(File.read(File.join(PROTOCOL_JSON, "openapi.json")))
    livery = JSON.parse(File.read(File.join(PROTOCOL_JSON, "livery.schema.json")))
    message = "data/schemas.json is old. Copy the schemas again (see the README of foreman-harness)."
    assert_equal api["components"]["schemas"], S.document["schemas"], message
    assert_equal livery, S.document["livery"], message
  end

  def keywords(value, found = Set.new)
    case value
    when Hash
      value.each do |key, item|
        found << key
        named = item.is_a?(Hash) && %w[properties $defs].include?(key)
        named ? item.each_value { |v| keywords(v, found) } : keywords(item, found)
      end
    when Array then value.each { |item| keywords(item, found) }
    end
    found
  end

  def test_the_checker_knows_each_keyword_of_the_schemas
    known = %w[$ref $schema $id $comment type const enum maxLength minLength pattern format minimum minItems items
               required properties additionalProperties allOf oneOf readOnly description title]
    assert_equal [], (keywords(S.document["schemas"].values) + keywords(S.document["livery"])).to_a - known
  end

  def test_check_write_gives_the_data_of_a_good_body
    data = S.check_write("session", { "data" => { "type" => "session", "attributes" => { "mode" => "strict" } } })
    assert_equal({ "type" => "session", "attributes" => { "mode" => "strict" } }, data)
  end

  def test_check_write_refuses_a_body_with_no_data
    refused("bad-request", nil) { S.check_write("session", { "nope" => 1 }) }
    refused("bad-request", nil) { S.check_write("session", []) }
  end

  def test_check_write_refuses_another_type
    refused("conflict", "/data/type") { S.check_write("session", { "data" => { "type" => "turn" } }) }
  end

  def test_check_write_refuses_a_value_that_is_not_in_the_enum
    error = refused("invalid", "/data/attributes/mode") do
      S.check_write("session", { "data" => { "type" => "session", "attributes" => { "mode" => "chaos" } } })
    end
    assert_match(/\Amode /, error.message)
  end

  def test_check_write_refuses_a_read_only_or_unknown_attribute
    error = refused("invalid", "/data/attributes/state") do
      S.check_write("session", { "data" => { "type" => "session", "attributes" => { "state" => "closed" } } })
    end
    assert_equal "state is not writable", error.message
    refused("invalid", "/data/attributes/magic") do
      S.check_write("tool", { "data" => { "type" => "tool", "attributes" => { "magic" => 1 } } })
    end
  end

  def test_check_write_refuses_a_read_only_or_unknown_relationship
    refused("invalid", "/data/relationships/turns") do
      S.check_write("session", { "data" => { "type" => "session", "relationships" => { "turns" => { "data" => [] } } } })
    end
    refused("invalid", "/data/relationships/owner") do
      S.check_write("session", { "data" => { "type" => "session", "relationships" => { "owner" => { "data" => nil } } } })
    end
  end

  def test_check_write_checks_patterns_lengths_and_formats
    tool = ->(attributes) { { "data" => { "type" => "tool", "attributes" => attributes } } }
    refused("invalid", "/data/attributes/name") { S.check_write("tool", tool.call("name" => "has space")) }
    refused("invalid", "/data/attributes/webhookUrl") { S.check_write("tool", tool.call("webhookUrl" => "not a url")) }
    refused("invalid", "/data/attributes/inputSchema") { S.check_write("tool", tool.call("inputSchema" => [])) }
    S.check_write("tool", tool.call("webhookUrl" => "https://example.com/hook", "description" => ""))
    refused("invalid", "/data/attributes/title") do
      S.check_write("session", { "data" => { "type" => "session", "attributes" => { "title" => "x" * 201 } } })
    end
  end

  def test_a_pattern_matches_the_whole_value_as_in_javascript
    ["echo\n", "echo\nbad name", "bad name\necho"].each do |name|
      refused("invalid", "/data/attributes/name") do
        S.check_write("tool", { "data" => { "type" => "tool", "attributes" => { "name" => name } } })
      end
    end
  end

  def test_check_write_checks_items_and_one_of
    rule = ->(triggers) { { "data" => { "type" => "rule", "attributes" => { "triggers" => triggers } } } }
    S.check_write("rule", rule.call([{ "glob" => "*.rb" }, { "keyword" => "deploy" }]))
    refused("invalid", "/data/attributes/triggers/1") { S.check_write("rule", rule.call([{ "glob" => "*.rb" }, { "x" => 1 }])) }
  end

  def test_check_write_checks_a_relationship_identifier
    refused("invalid", "/data/relationships/livery/data") do
      S.check_write("session", { "data" => { "type" => "session",
                                             "relationships" => { "livery" => { "data" => { "type" => "tool",
                                                                                            "id" => "x" } } } } })
    end
  end

  def test_check_attributes_needs_each_attribute
    refused("invalid", "/data/attributes/name") { S.check_attributes("tool", { "description" => "" }) }
    attributes = { "title" => nil, "mode" => "strict", "state" => "idle",
                   "createdAt" => "2026-12-03T10:00:00.000Z", "updatedAt" => "2026-12-03T10:00:00.000Z" }
    assert_equal attributes, S.check_attributes("session", attributes)
    refused("invalid", "/data/attributes/createdAt") do
      S.check_attributes("session", attributes.merge("createdAt" => "today"))
    end
  end

  def test_numbers_and_integers
    budget = ->(attributes) { { "data" => { "type" => "budget", "attributes" => attributes } } }
    S.check_write("budget", budget.call("maxSteps" => 3, "maxCostUsd" => 1.5))
    refused("invalid", "/data/attributes/maxSteps") { S.check_write("budget", budget.call("maxSteps" => 1.5)) }
    refused("invalid", "/data/attributes/maxSteps") { S.check_write("budget", budget.call("maxSteps" => -1)) }
    refused("invalid", "/data/attributes/maxSteps") { S.check_write("budget", budget.call("maxSteps" => true)) }
  end

  def test_a_format_does_not_apply_to_null
    times = { "type" => %w[string null], "format" => "date-time" }
    assert_nil S.validate(times, nil, "/startedAt")
    assert_equal "format", S.validate(times, "today", "/startedAt").keyword
  end

  def test_livery_problem
    livery = { "name" => "Bench", "tokens" => { "light" => {}, "dark" => {} }, "launcher" => { "mode" => "bubble" } }
    assert_nil S.livery_problem(livery)
    assert_equal "/name must be string", S.livery_problem(livery.merge("name" => 3))
    assert_equal "/ must have required property 'launcher'", S.livery_problem(livery.except("launcher"))
  end

  def test_tool_arguments_name_each_kind_of_problem_as_the_node_server
    schema = { "type" => "object", "properties" => { "q" => { "type" => "string" } }, "required" => ["q"],
               "additionalProperties" => false }
    check = ->(arguments) { Foreman::Harness::Schema.tool_arguments_problem("find", schema, arguments) }
    assert_nil check.call({ "q" => "x" })
    assert_equal 'The arguments of the tool find are not valid: the arguments must have the property "q". ' \
                 "Correct the arguments and call the tool again.", check.call({})
    assert_equal 'The arguments of the tool find are not valid: the arguments must not have the property "z". ' \
                 "Correct the arguments and call the tool again.", check.call({ "q" => "x", "z" => 1 })
    assert_nil Foreman::Harness::Schema.tool_arguments_problem("find", { "$ref" => "#/$defs/missing" }, {})
  end

  def test_the_problems_of_tool_arguments
    problem = lambda do |schema, value|
      Foreman::Harness::Schema.tool_arguments_problem("t", schema, value)
                              &.delete_prefix("The arguments of the tool t are not valid: ")
                              &.delete_suffix(". Correct the arguments and call the tool again.")
    end
    object = { "type" => "object", "required" => %w[a], "additionalProperties" => false,
               "properties" => { "a" => { "minLength" => 2 }, "b" => { "minItems" => 1, "items" => { "type" => "integer" } } } }
    [[object, {}, 'the arguments must have the property "a"'],
     [object, { "a" => "xx", "c" => 1 }, 'the arguments must not have the property "c"'],
     [object, { "a" => "x" }, "/a must NOT have fewer than 2 characters"],
     [object, { "a" => "xx", "b" => [] }, "/b must NOT have fewer than 1 items"],
     [object, { "a" => "xx", "b" => [1, 1.5] }, "/b/1 must be integer"], [object, { "a" => "xx", "b" => [2.0] }, nil],
     [{ "enum" => [1, "a", nil] }, 1.0, nil],
     [{ "enum" => [1] }, true, "the arguments must be equal to one of the allowed values"],
     [{ "const" => [1] }, [1], nil], [{ "const" => "a" }, "b", "the arguments must be equal to constant"],
     [{ "minimum" => 3 }, 2, "the arguments must be >= 3"], [{ "type" => "robot" }, 1, "the arguments must be robot"],
     [{ "allOf" => [{ "type" => "object" }, { "required" => ["z"] }] }, {}, 'the arguments must have the property "z"'],
     [{ "oneOf" => [{ "type" => "string" }, { "type" => "null" }] }, 1, "the arguments must match exactly one schema in oneOf"],
     [{ "$ref" => "#/components/schemas/Trigger" }, { "glob" => "" }, "the arguments must match exactly one schema in oneOf"],
     [{ "$ref" => "#/components/schemas/Trigger", "required" => ["x"] }, { "glob" => "a" },
      'the arguments must have the property "x"'],
     [{ "$ref" => "#/$defs/none" }, 1, nil], [true, {}, nil], [nil, {}, nil], [{ "items" => {} }, [1], nil],
     [{}, [1], nil]].each do |schema, value, expected|
      actual = problem.call(schema, value)
      expected.nil? ? assert_nil(actual, schema.inspect) : assert_equal(expected, actual)
    end
  end
end

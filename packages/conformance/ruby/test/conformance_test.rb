# frozen_string_literal: true

# The Ruby half of the language-neutral suite: the cases load and pass the structural check,
# and the Ruby matcher gives the result of each row of fixtures/matcher.json. The
# foreman-harness gem (M8) runs the cases against the Rails engine with this code.
require "minitest/autorun"
require "foreman_conformance"

class ConformanceTest < Minitest::Test
  def test_each_case_loads_with_no_problem
    cases = ForemanConformance.all_cases
    assert_operator cases.length, :>=, 10
    assert_equal cases.map { |c| c["id"] }.sort, cases.map { |c| c["id"] }
    cases.each { |c| assert_equal [], ForemanConformance.check_case(c), c["id"] }
  end

  def test_the_check_finds_each_problem_of_a_bad_case
    assert_equal [
      "id must be a lower-case name",
      "title must be a string",
      "covers must be a list of protocol parts",
      "steps must be a list of one or more steps"
    ], ForemanConformance.check_case({})
    bad = {
      "id" => "x", "title" => "t", "covers" => ["magic"],
      "steps" => [{ "request" => { "method" => "FETCH", "path" => "x", "auth" => "maybe",
                                   "headers" => { "a" => 1 } },
                    "expect" => { "status" => 99 } }]
    }
    assert_equal [
      "covers[0] must be one of version, auth, errors, rate-limits, resources",
      "steps[0].request.method must be one of GET, POST, PATCH, DELETE",
      "steps[0].request.path must start with /",
      "steps[0].request.auth must be one of valid, none, invalid, limited",
      "steps[0].request.headers.a must be a string",
      "steps[0].expect.status must be an HTTP status"
    ], ForemanConformance.check_case(bad)
  end

  ForemanConformance.fixture("matcher")["cases"].each do |row|
    define_method("test_matcher: #{row["name"]}") do
      result = ForemanConformance.match(row["expected"], row["actual"], row["captures"] || {})
      assert_equal row["match"], result[:ok], row["name"]
      assert_equal row["path"] || "", result[:path] unless result[:ok]
      assert_equal row["captured"], result[:captures] if result[:ok] && row["captured"]
    end
  end

  # The matcher before the health refactor passed 2219 nested lists and 3274 nested objects.
  def test_nested_values_of_1000_levels
    [->(inner) { { "a" => inner } }, ->(inner) { [inner] }].each do |wrap|
      expected = "$capture:x"
      actual = "deep"
      1000.times do
        expected = wrap.call(expected)
        actual = wrap.call(actual)
      end
      assert_equal({ ok: true, captures: { "x" => "deep" } }, ForemanConformance.match(expected, actual))
    end
  end

  def test_a_hash_that_holds_itself_ends_with_a_stack_error
    cycle = lambda do
      value = {}
      value["a"] = value
      value
    end
    assert_raises(SystemStackError) { ForemanConformance.match(cycle.call, cycle.call) }
  end

  def test_the_event_fixture_has_valid_and_invalid_events_with_paths
    events = ForemanConformance.fixture("events")
    assert_operator events["valid"].length, :>=, 8
    events["valid"].each { |row| assert_equal 1, row["event"]["v"], row["name"] }
    events["invalid"].each { |row| assert_kind_of String, row["path"], row["name"] }
  end

  def test_an_id_with_a_line_end_and_null_headers_are_problems
    request = { "method" => "GET", "path" => "/foreman/tools", "headers" => nil }
    step = { "request" => request, "expect" => { "status" => 200, "headers" => nil } }
    test_case = { "id" => "a\n", "title" => "t", "covers" => ["errors"], "steps" => [step] }
    assert_equal ["id must be a lower-case name", "steps[0].request.headers must be an object",
                  "steps[0].expect.headers must be an object"], ForemanConformance.check_case(test_case)
  end

  def test_a_poll_step_must_be_a_boolean
    good = { "id" => "x", "title" => "t", "covers" => ["version"],
             "steps" => [{ "poll" => true, "request" => { "method" => "GET", "path" => "/v" }, "expect" => { "status" => 200 } }] }
    assert_equal [], ForemanConformance.check_case(good)
    bad = good.merge("steps" => [good["steps"][0].merge("poll" => "yes")])
    assert_equal ["steps[0].poll must be a boolean"], ForemanConformance.check_case(bad)
  end

  def test_the_pending_list_names_cases_that_exist_for_each_server
    all = ForemanConformance.all_cases.map { |c| c["id"] }
    pending = ForemanConformance.pending
    assert_equal ForemanConformance::SERVERS.sort, pending.keys.sort
    pending.each { |server, ids| ids.each { |id| assert_includes all, id, server } }
  end

  def test_cases_for_a_server_leave_out_its_pending_cases
    all = ForemanConformance.all_cases.map { |c| c["id"] }
    pending = ForemanConformance.pending
    ForemanConformance::SERVERS.each do |server|
      assert_equal all - pending[server], ForemanConformance.cases_for(server).map { |c| c["id"] }
    end
    assert_equal all - pending.values.flatten, ForemanConformance.cases.map { |c| c["id"] }
  end

  def test_interpolate_puts_captures_into_strings
    assert_equal "/foreman/sessions/s1",
                 ForemanConformance.interpolate("/foreman/sessions/${s}", { "s" => "s1" })
    assert_raises(KeyError) { ForemanConformance.interpolate("${nope}", {}) }
  end
end

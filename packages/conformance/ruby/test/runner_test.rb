# frozen_string_literal: true

# The Ruby runner of the cases: it sends the requests of a case to a server and matches each
# answer, with the same rules as the TypeScript runner (packages/conformance/src/runner.ts).
require "minitest/autorun"
require "foreman_conformance"
require "foreman_conformance/runner"

class RunnerTest < Minitest::Test
  CASE = {
    "id" => "two-steps", "title" => "t", "covers" => ["resources"],
    "steps" => [
      { "request" => { "method" => "POST", "path" => "/foreman/sessions", "body" => { "data" => { "type" => "session" } } },
        "expect" => { "status" => 201, "headers" => { "content-type" => "$prefix:application/vnd.api+json" },
                      "body" => { "data" => { "id" => "$capture:session" } } } },
      { "request" => { "method" => "GET", "path" => "/foreman/sessions/${session}", "auth" => "limited",
                       "headers" => { "Foreman-Version" => "2" } },
        "expect" => { "status" => 200, "body" => { "data" => { "id" => "${session}" } } } }
    ]
  }.freeze

  # A fake server: it keeps each request and gives the answers in order.
  def server(answers)
    requests = []
    call = lambda do |request|
      requests << request
      answers.shift
    end
    [call, requests]
  end

  def test_a_case_passes_and_the_runner_sends_the_headers_and_the_captures
    call, requests = server([
                              [201, { "Content-Type" => "application/vnd.api+json" }, '{"data":{"id":"s1"}}'],
                              [200, {}, '{"data":{"id":"s1"}}']
                            ])
    assert_equal({ id: "two-steps", ok: true }, ForemanConformance.run_case(CASE, call))
    first, second = requests
    assert_equal "POST", first[:method]
    assert_equal({ "accept" => "application/vnd.api+json", "foreman-version" => "1",
                   "authorization" => "Bearer conformance", "content-type" => "application/vnd.api+json" }, first[:headers])
    assert_equal '{"data":{"type":"session"}}', first[:body]
    assert_equal "/foreman/sessions/s1", second[:path]
    assert_nil second[:body]
    assert_equal "Bearer conformance-limited", second[:headers]["authorization"]
    assert_equal "2", second[:headers]["foreman-version"]
    refute second[:headers].key?("content-type")
  end

  def test_no_token_for_auth_none
    call, requests = server([[200, {}, "{}"]])
    step = { "request" => { "method" => "GET", "path" => "/v", "auth" => "none" }, "expect" => { "status" => 200 } }
    ForemanConformance.run_case({ "id" => "x", "steps" => [step] }, call)
    refute requests[0][:headers].key?("authorization")
  end

  def test_a_wrong_status_fails_at_its_step
    call, = server([[500, {}, ""]])
    assert_equal({ id: "two-steps", ok: false, step: 0, path: "status", message: "expected 201, got 500" },
                 ForemanConformance.run_case(CASE, call))
  end

  def test_a_body_that_is_not_json_fails
    call, = server([[201, {}, "oops"]])
    assert_equal({ id: "two-steps", ok: false, step: 0, path: "body", message: "is not JSON" },
                 ForemanConformance.run_case(CASE, call))
  end

  def test_a_wrong_body_and_a_wrong_header_fail_with_the_path
    call, = server([[201, { "content-type" => "application/vnd.api+json" }, '{"data":{}}']])
    result = ForemanConformance.run_case(CASE, call)
    assert_equal ["body.data.id", "is missing"], result.values_at(:path, :message)
    call, = server([[201, { "content-type" => "text/html" }, '{"data":{"id":"s1"}}']])
    assert_equal "headers.content-type", ForemanConformance.run_case(CASE, call)[:path]
    call, = server([[201, {}, '{"data":{"id":"s1"}}']])
    assert_equal ["headers.content-type", "is missing"], ForemanConformance.run_case(CASE, call).values_at(:path, :message)
  end

  POLLED = {
    "id" => "turn-poll", "title" => "t", "covers" => ["resources"],
    "steps" => [{ "poll" => true, "request" => { "method" => "GET", "path" => "/foreman/turns/t1" },
                  "expect" => { "status" => 200, "body" => { "data" => { "attributes" => { "state" => "done" } } } } }]
  }.freeze

  def turn(state) = [200, {}, JSON.generate({ "data" => { "id" => "t1", "attributes" => { "state" => state } } })]

  def test_a_poll_step_is_sent_again_with_a_pause_until_it_matches
    call, requests = server([turn("pending"), [404, {}, ""], turn("done")])
    pauses = []
    assert_equal({ id: "turn-poll", ok: true }, ForemanConformance.run_case(POLLED, call, sleep: ->(s) { pauses << s }))
    assert_equal 3, requests.length
    assert_equal [0.05, 0.05], pauses
  end

  def test_a_poll_step_reports_its_last_failure_after_the_last_try
    call, requests = server(Array.new(ForemanConformance::POLL_TRIES) { turn("pending") })
    result = ForemanConformance.run_case(POLLED, call, sleep: ->(_) {})
    assert_equal({ id: "turn-poll", ok: false, step: 0, path: "body.data.attributes.state",
                   message: 'expected "done", got "pending"' }, result)
    assert_equal ForemanConformance::POLL_TRIES, requests.length
  end

  def test_a_token_that_the_run_does_not_give_has_its_default
    call, requests = server([[201, { "content-type" => "application/vnd.api+json" }, '{"data":{"id":"s1"}}'],
                             [200, {}, '{"data":{"id":"s1"}}']])
    report = ForemanConformance.run_suite([CASE], call, tokens: { "valid" => "mine" })
    assert_equal 1, report[:passed]
    assert_equal(["Bearer mine", "Bearer conformance-limited"], requests.map { |r| r[:headers]["authorization"] })
  end

  def test_run_suite_counts_the_results
    call, = server([[201, { "content-type" => "application/vnd.api+json" }, '{"data":{"id":"s1"}}'],
                    [200, {}, '{"data":{"id":"s1"}}'], [500, {}, ""]])
    report = ForemanConformance.run_suite([CASE, CASE], call)
    assert_equal [1, 1], report.values_at(:passed, :failed)
    assert_equal([true, false], report[:results].map { |r| r[:ok] })
  end
end

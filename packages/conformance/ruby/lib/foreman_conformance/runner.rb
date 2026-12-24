# frozen_string_literal: true

require "json"
require "stringio"
require_relative "../foreman_conformance"

# The Ruby runner of the cases. It sends the requests of each case to a server and matches each
# answer. The same rules as the TypeScript runner (packages/conformance/src/runner.ts). The
# foreman-rails gem runs it against the Rails engine in process.
module ForemanConformance
  MEDIA_TYPE = "application/vnd.api+json"
  DEFAULT_TOKENS = { "valid" => "conformance", "invalid" => "conformance-invalid",
                     "limited" => "conformance-limited" }.freeze

  module_function

  def request_headers(auth, tokens, body, extra)
    headers = { "accept" => MEDIA_TYPE, "foreman-version" => "1" }
    headers["authorization"] = "Bearer #{tokens.fetch(auth)}" unless auth == "none"
    headers["content-type"] = MEDIA_TYPE unless body.nil?
    extra.each { |name, value| headers[name.downcase] = value }
    headers
  end

  # The number of times that the runner sends a poll step, and the pause (in seconds) between
  # two tries.
  POLL_TRIES = 100
  POLL_PAUSE = 0.05

  def build_request(step, captures, tokens)
    request = step["request"]
    body = request.key?("body") ? JSON.generate(interpolate(request["body"], captures)) : nil
    headers = request_headers(request["auth"] || "valid", tokens, body, interpolate(request["headers"] || {}, captures))
    { method: request["method"], path: interpolate(request["path"], captures), headers: headers, body: body }
  end

  # Gives [:ok, captures] or [:fail, path, message].
  def check_body(expected, text, captures)
    json = begin
      JSON.parse(text)
    rescue JSON::ParserError
      return [:fail, "body", "is not JSON"]
    end
    result = match(expected, json, captures)
    return [:fail, result[:path].empty? ? "body" : "body.#{result[:path]}", result[:message]] unless result[:ok]

    [:ok, result[:captures]]
  end

  # Gives [:ok, captures] or [:fail, path, message].
  def check_headers(expected_headers, answer_headers, captures)
    lower = answer_headers.to_h.transform_keys(&:downcase)
    expected_headers.each do |name, expected|
      actual = lower[name.downcase]
      result = match({ name => expected }, actual.nil? ? {} : { name => actual }, captures)
      return [:fail, "headers.#{result[:path]}", result[:message]] unless result[:ok]

      captures = result[:captures]
    end
    [:ok, captures]
  end

  # Sends the request of one step and matches the answer. Gives [:ok, captures] or
  # [:fail, path, message].
  def run_step(step, call, captures, tokens)
    expect = step["expect"]
    status, answer_headers, text = call.call(build_request(step, captures, tokens))
    return [:fail, "status", "expected #{expect['status']}, got #{status}"] unless status == expect["status"]

    if expect.key?("body")
      result = check_body(expect["body"], text, captures)
      return result unless result[0] == :ok

      captures = result[1]
    end
    check_headers(expect["headers"] || {}, answer_headers, captures)
  end

  # Runs the steps of one case, in order, and stops at the first step that fails. It sends a
  # poll step again until it matches, POLL_TRIES times at most. `call` gets
  # { method:, path:, headers:, body: } (body is JSON text or nil) and gives
  # [status, headers, body text]. Gives { id:, ok: true } or { id:, ok: false, step:, path:, message: }.
  def run_case(test_case, call, tokens: DEFAULT_TOKENS, sleep: ->(seconds) { Kernel.sleep(seconds) })
    tokens = DEFAULT_TOKENS.merge(tokens)
    captures = {}
    test_case["steps"].each_with_index do |step, index|
      tries = step["poll"] == true ? POLL_TRIES : 1
      result = run_step(step, call, captures, tokens)
      (tries - 1).times do
        break if result[0] == :ok

        sleep.call(POLL_PAUSE)
        result = run_step(step, call, captures, tokens)
      end
      return { id: test_case["id"], ok: false, step: index, path: result[1], message: result[2] } unless result[0] == :ok

      captures = result[1]
    end
    { id: test_case["id"], ok: true }
  end

  # Runs each case, one after the other, and counts the results.
  def run_suite(test_cases, call, tokens: DEFAULT_TOKENS)
    results = test_cases.map { |test_case| run_case(test_case, call, tokens: tokens) }
    passed = results.count { |result| result[:ok] }
    { results: results, passed: passed, failed: results.length - passed }
  end

  # A `call` for a Rack app, in process. It needs the rack gem.
  def rack_call(app)
    require "rack/mock"
    lambda do |request|
      env = request[:headers].each_with_object({}) do |(name, value), out|
        key = name.upcase.tr("-", "_")
        out[key == "CONTENT_TYPE" ? key : "HTTP_#{key}"] = value
      end
      env[:input] = request[:body] unless request[:body].nil?
      response = Rack::MockRequest.new(app).request(request[:method], request[:path], env)
      [response.status, response.headers, response.body]
    end
  end
end

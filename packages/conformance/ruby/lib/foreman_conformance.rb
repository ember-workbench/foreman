# frozen_string_literal: true

require "json"
require_relative "foreman_conformance/matcher"

# The Ruby reader of the Foreman conformance suite: the cases, the structural check of a case,
# the fixtures, and the matcher. The rules are the same as in the TypeScript runner
# (packages/conformance/src); fixtures/matcher.json checks both.
module ForemanConformance
  ROOT = File.expand_path("../..", __dir__)
  PARTS = %w[version auth errors rate-limits resources].freeze
  METHODS = %w[GET POST PATCH DELETE].freeze
  AUTHS = %w[valid none invalid limited].freeze
  # The servers of the gate. Each one has a list of cases that it does not pass yet (ADR 0100).
  SERVERS = %w[node rails fastapi].freeze
  ID = /\A[a-z0-9]+(-[a-z0-9]+)*\z/

  module_function

  # Each case of cases/, sorted by id.
  def all_cases(dir = File.join(ROOT, "cases"))
    Dir[File.join(dir, "*.json")].map { |file| JSON.parse(File.read(file)) }.sort_by { |c| c["id"] }
  end

  # The ids of the cases that each server does not pass yet (pending.json, ADR 0100).
  def pending
    value = JSON.parse(File.read(File.join(ROOT, "pending.json")))
    SERVERS.to_h { |server| [server, value.fetch(server, [])] }
  end

  # The cases that `server` passes: each case that is not in its pending list.
  def cases_for(server, dir = File.join(ROOT, "cases"))
    waiting = pending.fetch(server)
    all_cases(dir).reject { |c| waiting.include?(c["id"]) }
  end

  # The cases that no server has in its pending list.
  def cases(dir = File.join(ROOT, "cases"))
    waiting = pending.values.flatten
    all_cases(dir).reject { |c| waiting.include?(c["id"]) }
  end

  # A fixture of fixtures/: "events" or "matcher".
  def fixture(name)
    JSON.parse(File.read(File.join(ROOT, "fixtures", "#{name}.json")))
  end

  # The problems of a case, as text. An empty list for a good case.
  def check_case(value)
    return ["the case must be an object"] unless value.is_a?(Hash)

    problems = []
    problems << "id must be a lower-case name" unless value["id"].is_a?(String) && ID.match?(value["id"])
    problems << "title must be a string" unless value["title"].is_a?(String)
    check_covers(value["covers"], problems)
    check_steps(value["steps"], problems)
    problems
  end

  def check_covers(covers, problems)
    return problems << "covers must be a list of protocol parts" unless covers.is_a?(Array) && !covers.empty?

    covers.each_with_index do |part, index|
      problems << "covers[#{index}] must be one of #{PARTS.join(', ')}" unless PARTS.include?(part)
    end
  end

  def check_steps(steps, problems)
    return problems << "steps must be a list of one or more steps" unless steps.is_a?(Array) && !steps.empty?

    steps.each_with_index { |step, index| check_step(step, "steps[#{index}]", problems) }
  end

  def check_request(request, path, problems)
    return problems << "#{path}.request must be an object" unless request.is_a?(Hash)

    problems << "#{path}.request.method must be one of #{METHODS.join(', ')}" unless METHODS.include?(request["method"])
    problems << "#{path}.request.path must start with /" unless request["path"].is_a?(String) && request["path"].start_with?("/")
    if request.key?("auth") && !AUTHS.include?(request["auth"])
      problems << "#{path}.request.auth must be one of #{AUTHS.join(', ')}"
    end
    check_strings(request.fetch("headers", {}), "#{path}.request.headers", problems)
  end

  def check_expect(expect, path, problems)
    return problems << "#{path}.expect must be an object" unless expect.is_a?(Hash)

    status = expect["status"]
    problems << "#{path}.expect.status must be an HTTP status" unless status.is_a?(Integer) && status.between?(100, 599)
    check_strings(expect.fetch("headers", {}), "#{path}.expect.headers", problems)
  end

  def check_step(step, path, problems)
    return problems << "#{path} must be an object" unless step.is_a?(Hash)

    check_request(step["request"], path, problems)
    problems << "#{path}.poll must be a boolean" if step.key?("poll") && ![true, false].include?(step["poll"])
    check_expect(step["expect"], path, problems)
  end

  def check_strings(value, path, problems)
    return problems << "#{path} must be an object" unless value.is_a?(Hash)

    value.each { |key, item| problems << "#{path}.#{key} must be a string" unless item.is_a?(String) }
  end
end

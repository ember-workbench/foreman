# frozen_string_literal: true

require "json"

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
  ISO_TIME = /\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})\z/

  # A difference between the expectation and the answer.
  class Mismatch < StandardError
    attr_reader :path

    def initialize(path, message)
      super(message)
      @path = path
    end
  end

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
    covers = value["covers"]
    if covers.is_a?(Array) && !covers.empty?
      covers.each_with_index do |part, index|
        problems << "covers[#{index}] must be one of #{PARTS.join(', ')}" unless PARTS.include?(part)
      end
    else
      problems << "covers must be a list of protocol parts"
    end
    steps = value["steps"]
    if steps.is_a?(Array) && !steps.empty?
      steps.each_with_index { |step, index| check_step(step, "steps[#{index}]", problems) }
    else
      problems << "steps must be a list of one or more steps"
    end
    problems
  end

  def check_request(request, path, problems)
    return problems << "#{path}.request must be an object" unless request.is_a?(Hash)

    problems << "#{path}.request.method must be one of #{METHODS.join(', ')}" unless METHODS.include?(request["method"])
    problems << "#{path}.request.path must start with /" unless request["path"].is_a?(String) && request["path"].start_with?("/")
    if request.key?("auth") && !AUTHS.include?(request["auth"])
      problems << "#{path}.request.auth must be one of #{AUTHS.join(', ')}"
    end
    check_strings(request["headers"], "#{path}.request.headers", problems)
  end

  def check_expect(expect, path, problems)
    return problems << "#{path}.expect must be an object" unless expect.is_a?(Hash)

    status = expect["status"]
    problems << "#{path}.expect.status must be an HTTP status" unless status.is_a?(Integer) && status.between?(100, 599)
    check_strings(expect["headers"], "#{path}.expect.headers", problems)
  end

  def check_step(step, path, problems)
    return problems << "#{path} must be an object" unless step.is_a?(Hash)

    check_request(step["request"], path, problems)
    problems << "#{path}.poll must be a boolean" if step.key?("poll") && ![true, false].include?(step["poll"])
    check_expect(step["expect"], path, problems)
  end

  def check_strings(value, path, problems)
    return if value.nil?
    return problems << "#{path} must be an object" unless value.is_a?(Hash)

    value.each { |key, item| problems << "#{path}.#{key} must be a string" unless item.is_a?(String) }
  end

  # Puts the captured values into each ${name} of a string, or of the strings of a value.
  def interpolate(value, captures)
    case value
    when String then value.gsub(/\$\{([\w-]+)\}/) { captures.fetch(Regexp.last_match(1)).to_s }
    when Array then value.map { |item| interpolate(item, captures) }
    when Hash then value.transform_values { |item| interpolate(item, captures) }
    else value
    end
  end

  # Matches an answer against an expectation. Returns { ok: true, captures: } or
  # { ok: false, path:, message: }.
  def match(expected, actual, captures = {})
    found = captures.dup
    check(expected, actual, found)
    { ok: true, captures: found }
  rescue Mismatch => e
    { ok: false, path: e.path, message: e.message }
  end

  def join(path, key)
    return "#{path}[#{key}]" if key.is_a?(Integer)

    path.empty? ? key : "#{path}.#{key}"
  end

  def show(value)
    JSON.generate(value)
  end

  # What a simple placeholder accepts.
  SIMPLE_PLACEHOLDERS = {
    "$any" => [->(_actual) { true }, "anything"],
    "$string" => [->(actual) { actual.is_a?(String) }, "a string"],
    "$number" => [->(actual) { actual.is_a?(Numeric) }, "a number"],
    "$digits" => [->(actual) { actual.is_a?(String) && actual.match?(/\A\d+\z/) }, "digits"],
    "$time" => [->(actual) { actual.is_a?(String) && ISO_TIME.match?(actual) }, "an ISO 8601 time"]
  }.freeze

  def fail_with(path, what, actual)
    raise Mismatch.new(path, "expected #{what}, got #{show(actual)}")
  end

  def placeholder(expected, actual, path, captures)
    if SIMPLE_PLACEHOLDERS.key?(expected)
      accepts, what = SIMPLE_PLACEHOLDERS.fetch(expected)
      fail_with(path, what, actual) unless accepts.call(actual)
    elsif expected.start_with?("$prefix:")
      prefix = expected.delete_prefix("$prefix:")
      fail_with(path, "a value that starts with #{show(prefix)}", actual) unless actual.is_a?(String) && actual.start_with?(prefix)
    elsif expected.start_with?("$capture:")
      fail_with(path, "a value to capture", actual) unless actual.is_a?(String) || actual.is_a?(Numeric)
      captures[expected.delete_prefix("$capture:")] = actual
    else
      raise Mismatch.new(path, "unknown placeholder #{expected}")
    end
  end

  def check_list(expected, actual, path, todo)
    raise Mismatch.new(path, "expected a list, got #{show(actual)}") unless actual.is_a?(Array)
    raise Mismatch.new(path, "expected #{expected.length} items, got #{actual.length}") unless actual.length == expected.length

    (expected.length - 1).downto(0) { |index| todo.push([expected[index], actual[index], join(path, index), nil]) }
  end

  def check_field(item, actual, path, key, todo)
    present = actual.key?(key)
    if item == "$absent"
      raise Mismatch.new(join(path, key), "must be absent") if present

      return
    end
    raise Mismatch.new(join(path, key), "is missing") unless present

    todo.push([item, actual[key], join(path, key), nil])
  end

  def check_object(expected, actual, path, todo)
    raise Mismatch.new(path, "expected an object, got #{show(actual)}") unless actual.is_a?(Hash)

    expected.to_a.reverse_each { |key, item| todo.push([item, actual, path, [key]]) }
  end

  def placeholder?(text)
    text.start_with?("$") && !text.start_with?("$$", "${")
  end

  def literal(text, captures)
    text.start_with?("$$") ? text[1..] : interpolate(text, captures)
  end

  def check_value(expected, actual, path)
    same = expected.instance_of?(actual.class) || (expected.is_a?(Numeric) && actual.is_a?(Numeric))
    raise Mismatch.new(path, "expected #{show(expected)}, got #{show(actual)}") unless same && expected == actual
  end

  # Checks one value. A list or an object puts the checks of its items on `todo`. A step is
  # [expected, actual, path, field]: with a field (in an array, as [key]), it is the check of
  # that field of the object `actual`, and `path` is the path of that object.
  def visit(step, captures, todo)
    expected, actual, path, field = step
    return check_field(expected, actual, path, field.first, todo) if field

    return placeholder(expected, actual, path, captures) if expected.is_a?(String) && placeholder?(expected)

    expected = literal(expected, captures) if expected.is_a?(String)
    case expected
    when Array then check_list(expected, actual, path, todo)
    when Hash then check_object(expected, actual, path, todo)
    else check_value(expected, actual, path)
    end
  end

  # Checks in the order of a depth-first walk. The walk keeps its own list of checks.
  def check(expected, actual, captures)
    todo = [[expected, actual, "", nil]]
    visit(todo.pop, captures, todo) until todo.empty?
  end
end

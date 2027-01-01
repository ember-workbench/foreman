# frozen_string_literal: true

require "json"

# The Ruby matcher of the expectations. The same rules as the TypeScript matcher
# (packages/conformance/src/match.ts); fixtures/matcher.json checks both.
module ForemanConformance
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
    check(expected, actual, "", found)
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

  # The placeholders with no argument: what each one accepts, and its name in the message.
  SIMPLE_PLACEHOLDERS = {
    "$any" => [->(_actual) { true }, "anything"],
    "$string" => [->(actual) { actual.is_a?(String) }, "a string"],
    "$number" => [->(actual) { actual.is_a?(Numeric) }, "a number"],
    "$digits" => [->(actual) { actual.is_a?(String) && actual.match?(/\A\d+\z/) }, "digits"],
    "$time" => [->(actual) { actual.is_a?(String) && ISO_TIME.match?(actual) }, "an ISO 8601 time"]
  }.freeze

  def placeholder?(expected)
    expected.is_a?(String) && expected.start_with?("$") && !expected.start_with?("$$", "${")
  end

  def check_placeholder(expected, actual, path, captures)
    if SIMPLE_PLACEHOLDERS.key?(expected)
      accepts, what = SIMPLE_PLACEHOLDERS.fetch(expected)
      raise Mismatch.new(path, "expected #{what}, got #{show(actual)}") unless accepts.call(actual)
    elsif expected.start_with?("$prefix:")
      check_prefix(expected.delete_prefix("$prefix:"), actual, path)
    elsif expected.start_with?("$capture:")
      capture(expected.delete_prefix("$capture:"), actual, path, captures)
    else
      raise Mismatch.new(path, "unknown placeholder #{expected}")
    end
  end

  def check_prefix(prefix, actual, path)
    return if actual.is_a?(String) && actual.start_with?(prefix)

    raise Mismatch.new(path, "expected a value that starts with #{show(prefix)}, got #{show(actual)}")
  end

  def capture(name, actual, path, captures)
    fits = actual.is_a?(String) || actual.is_a?(Numeric)
    raise Mismatch.new(path, "expected a value to capture, got #{show(actual)}") unless fits

    captures[name] = actual
  end

  # Checks a string that is not a placeholder, a number, a boolean or nil.
  def check_plain(expected, actual, path, captures)
    if expected.is_a?(String)
      expected = expected.start_with?("$$") ? expected[1..] : interpolate(expected, captures)
    end
    same = expected.instance_of?(actual.class) || (expected.is_a?(Numeric) && actual.is_a?(Numeric))
    raise Mismatch.new(path, "expected #{show(expected)}, got #{show(actual)}") unless same && expected == actual
  end

  # Checks that `actual` is a list with the length of `expected`. It does not check the items.
  def check_length(expected, actual, path)
    raise Mismatch.new(path, "expected a list, got #{show(actual)}") unless actual.is_a?(Array)
    return if actual.length == expected.length

    raise Mismatch.new(path, "expected #{expected.length} items, got #{actual.length}")
  end

  # Checks that a field is there, or is absent. True when its value needs a check too.
  def check_presence(item, present, path)
    if item == "$absent"
      raise Mismatch.new(path, "must be absent") if present

      return false
    end
    raise Mismatch.new(path, "is missing") unless present

    true
  end

  # Checks a value and all that is in it. Only this method calls itself: a helper between two
  # levels uses more of the stack, and then a deep value fails (conformance_test.rb).
  def check(expected, actual, path, captures)
    if placeholder?(expected)
      check_placeholder(expected, actual, path, captures)
    elsif expected.is_a?(Array)
      check_length(expected, actual, path)
      expected.each_with_index { |item, index| check(item, actual[index], join(path, index), captures) }
    elsif expected.is_a?(Hash)
      raise Mismatch.new(path, "expected an object, got #{show(actual)}") unless actual.is_a?(Hash)

      expected.each do |key, item|
        check(item, actual[key], join(path, key), captures) if check_presence(item, actual.key?(key), join(path, key))
      end
    else
      check_plain(expected, actual, path, captures)
    end
  end
end

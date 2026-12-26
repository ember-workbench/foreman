# frozen_string_literal: true

require "json"
require "time"

module Foreman
  module Harness
    # parse_event: the trust boundary of the session events (ADR 0009). The same checks and
    # limits as parseEvent of @foreman-ts/protocol. fixtures/events.json of the conformance
    # suite checks both.
    module Events
      MAX_NAME_LENGTH = 256
      # The largest whole number that JavaScript keeps exactly.
      MAX_SEQ = (2**53) - 1
      DEFAULT_LIMITS = { max_event_bytes: 1024 * 1024, max_name_length: MAX_NAME_LENGTH, max_depth: 32 }.freeze
      SERVER_TYPES = %w[token.delta machine tool.call presence notification error tool.resume].freeze
      CLIENT_TYPES = %w[tool.result].freeze
      NOTIFICATION_KINDS = %w[run-done approval-needed error].freeze
      TURN_MODES = %w[strict round-robin moderator handoff].freeze
      HUMAN_KINDS = %w[approval form choice].freeze
      ISO_TIME = /\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\z/

      # The events of each machine, with the type of each argument (ADR 0003, ADR 0013).
      MACHINES = {
        "session" => {
          "claim" => ["name"], "release" => [], "submit" => ["names"], "handOff" => ["name"],
          "acceptHandoff" => [], "agentDone" => [], "stop" => [], "pause" => [], "resume" => [],
          "setMode" => [TURN_MODES], "close" => []
        },
        "turn" => {
          "stream" => [], "requestTool" => ["name"], "receiveToolResult" => ["name"],
          "requestHuman" => [HUMAN_KINDS], "answerHuman" => [], "finish" => [], "fail" => ["text"],
          "cancel" => []
        },
        "tool-call" => {
          "requestApproval" => [], "approve" => [], "deny" => ["name?"], "run" => [], "succeed" => [],
          "fail" => ["text"], "cancel" => []
        }
      }.freeze

      # A problem of an event.
      class Failure < StandardError
        attr_reader :code, :path

        def initialize(code, path, message)
          super(message)
          @code = code
          @path = path
        end
      end

      module_function

      # Checks an event that arrived, as JSON text or as a parsed value. Gives
      # { ok: true, event: } with a new event that has only the fields of the protocol, or
      # { ok: false, error: { code:, path:, message: } }. `from` is :client or :server.
      def parse_event(input, from: nil, limits: {})
        checker = Checker.new(DEFAULT_LIMITS.merge(limits))
        event = if input.is_a?(String)
                  checker.event(checker.parsed(input), from&.to_sym)
                else
                  checker.event(input, from&.to_sym).tap { |copy| checker.check_size(JSON.generate(copy)) }
                end
        { ok: true, event: event }
      rescue Failure => e
        { ok: false, error: { code: e.code, path: e.path, message: e.message } }
      end

      # Checks the name and the arguments of a machine event. Gives nil, or the problem.
      def check_machine_event(machine, event, args)
        events = MACHINES.fetch(machine)
        return "#{machine} has no event #{event}" unless events.key?(event)

        types = events[event]
        required = types.count { |type| type != "name?" }
        if args.length < required || args.length > types.length
          count = required == types.length ? required.to_s : "#{required} to #{types.length}"
          return "#{event} takes #{count} arguments, not #{args.length}"
        end
        args.each_with_index do |value, index|
          problem = check_argument(types[index], value, "args[#{index}]")
          return problem if problem
        end
        nil
      end

      def name?(value) = value.is_a?(String) && !value.empty? && value.length <= MAX_NAME_LENGTH

      def check_argument(type, value, path)
        valid, expected = case type
                          when Array then [type.include?(value), "one of #{type.join(', ')}"]
                          when "name", "name?" then [name?(value), "a name"]
                          when "names" then [names?(value), "a list of one or more names"]
                          else [value.is_a?(String), "a string"]
                          end
        "#{path} must be #{expected}" unless valid
      end

      def names?(value) = value.is_a?(Array) && !value.empty? && value.all? { |item| name?(item) }

      # The checks of one event, with the limits and the path of each field.
      class Checker
        attr_reader :limits

        def initialize(limits) = @limits = limits

        def fail(path, message, code = "invalid-event") = raise(Failure.new(code, path, message))
        def too_large = fail("", "is larger than #{@limits[:max_event_bytes]} bytes", "too-large")

        def check_size(text) = text.bytesize > @limits[:max_event_bytes] && too_large

        def parsed(text)
          check_size(text)
          JSON.parse(text)
        rescue JSON::ParserError
          fail("", "is not JSON")
        end

        def join(path, key)
          return "#{path}[#{key}]" if key.is_a?(Integer)

          path.empty? ? key : "#{path}.#{key}"
        end

        def object(value, path)
          fail(path, "must be an object") unless value.is_a?(Hash)
          value
        end

        def string(value, path)
          fail(path, "must be a string") unless value.is_a?(String)
          value
        end

        def name(value, path)
          unless value.is_a?(String) && !value.empty? && value.length <= @limits[:max_name_length]
            fail(path, "must be a name")
          end
          value
        end

        def one_of(value, choices, path)
          fail(path, "must be one of #{choices.join(', ')}") unless value.is_a?(String) && choices.include?(value)
          value
        end

        # A copy of a JSON value, within the depth limit.
        def json(value, path, depth)
          fail(path, "is nested deeper than #{@limits[:max_depth]} levels") if depth > @limits[:max_depth]
          case value
          when nil, String, true, false, Integer then value
          when Float
            fail(path, "must be JSON data") unless value.finite?
            value
          when Array then value.each_with_index.map { |item, index| json(item, join(path, index), depth + 1) }
          when Hash then json_object(value, path, depth)
          else fail(path, "must be JSON data")
          end
        end

        def json_object(value, path, depth)
          source = object(value, path)
          source.each_with_object({}) do |(key, item), copy|
            fail(path, "must be JSON data") unless key.is_a?(String)
            copy[key] = json(item, join(path, key), depth + 1)
          end
        end

        def event(input, from)
          source = object(input, "")
          fail("v", "must be 1") unless source["v"] == 1 && source["v"].is_a?(Integer)
          type = event_type(source["type"], from)
          session = name(source["session"], "session")
          seq = source["seq"]
          fail("seq", "must be a whole number, 0 or more") unless seq.is_a?(Integer) && (0..MAX_SEQ).cover?(seq)
          fail("at", "must be an ISO 8601 time") unless time?(source["at"])
          envelope = { "v" => 1, "session" => session, "seq" => seq, "at" => source["at"] }
          envelope.merge(body(type, source))
        end

        # The type of an event that the sender `from` can send.
        def event_type(type, from)
          fail("type", "is not an event type") unless (SERVER_TYPES + CLIENT_TYPES).include?(type)
          fail("type", "a client cannot send #{type}") if from == :client && !CLIENT_TYPES.include?(type)
          fail("type", "the server cannot send #{type}") if from == :server && CLIENT_TYPES.include?(type)
          type
        end

        def time?(value)
          return false unless value.is_a?(String) && ISO_TIME.match?(value)

          Time.iso8601(value)
          true
        rescue ArgumentError
          false
        end

        def body(type, source)
          case type
          when "token.delta" then token_delta(source)
          when "machine" then machine(source)
          when "tool.call" then tool_call(source)
          when "tool.result" then tool_result(source)
          when "presence" then presence(source)
          when "notification" then notification(source)
          when "tool.resume" then tool_resume(source)
          else
            { "type" => "error", "code" => name(source["code"], "code"), "message" => string(source["message"], "message") }
          end
        end

        def token_delta(source)
          { "type" => "token.delta", "turn" => name(source["turn"], "turn"),
            "message" => name(source["message"], "message"), "text" => string(source["text"], "text") }
        end

        def tool_call(source)
          { "type" => "tool.call", "toolCall" => name(source["toolCall"], "toolCall"), "turn" => name(source["turn"], "turn"),
            "name" => name(source["name"], "name"), "arguments" => json_object(source["arguments"], "arguments", 2) }
        end

        def machine(source)
          machine = one_of(source["machine"], MACHINES.keys, "machine")
          id = name(source["id"], "id")
          event = name(source["event"], "event")
          raw = source["args"]
          fail("args", "must be a list") unless raw.is_a?(Array)
          args = raw.each_with_index.map { |arg, index| json(arg, "args[#{index}]", 2) }
          problem = Events.check_machine_event(machine, event, args)
          fail_machine(machine, problem) if problem
          { "type" => "machine", "machine" => machine, "id" => id, "event" => event, "args" => args }
        end

        # Fails with the path of the field that has the problem.
        def fail_machine(machine, problem)
          fail("event", problem) if problem.start_with?("#{machine} has no event")
          argument = /\A(args\[\d+\]) (.*)\z/.match(problem)
          fail(argument[1], argument[2]) if argument
          fail("args", problem)
        end

        def tool_result(source)
          tool_call = name(source["toolCall"], "toolCall")
          ok = source["ok"]
          if ok == true
            fail("result", "must be JSON data") unless source.key?("result")
            return { "type" => "tool.result", "toolCall" => tool_call, "ok" => true,
                     "result" => json(source["result"], "result", 2) }
          end
          fail("ok", "must be true or false") unless ok == false
          error = object(source["error"], "error")
          message = string(error["message"], "error.message")
          copy = { "message" => message }
          copy["code"] = name(error["code"], "error.code") if error.key?("code")
          { "type" => "tool.result", "toolCall" => tool_call, "ok" => false, "error" => copy }
        end

        def presence(source)
          members = source["members"]
          fail("members", "must be a list") unless members.is_a?(Array)
          holder = source["holder"]
          list = members.each_with_index.map do |value, index|
            path = "members[#{index}]"
            member = object(value, path)
            copy = { "id" => name(member["id"], "#{path}.id"), "kind" => one_of(member["kind"], %w[user agent], "#{path}.kind") }
            copy["name"] = string(member["name"], "#{path}.name") if member.key?("name")
            copy
          end
          { "type" => "presence", "members" => list, "holder" => holder.nil? ? nil : name(holder, "holder") }
        end

        def tool_resume(source)
          event = { "type" => "tool.resume", "toolCall" => name(source["toolCall"], "toolCall"),
                    "turn" => name(source["turn"], "turn"), "approval" => name(source["approval"], "approval") }
          fail("approved", "must be true or false") unless [true, false].include?(source["approved"])
          event["approved"] = source["approved"]
          event["reason"] = string(source["reason"], "reason") if source.key?("reason")
          event
        end

        def notification(source)
          event = { "type" => "notification", "kind" => one_of(source["kind"], NOTIFICATION_KINDS, "kind"),
                    "title" => string(source["title"], "title") }
          event["turn"] = name(source["turn"], "turn") if source.key?("turn")
          event["toolCall"] = name(source["toolCall"], "toolCall") if source.key?("toolCall")
          event
        end
      end
    end
  end
end

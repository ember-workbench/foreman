# frozen_string_literal: true

require "json"

module Foreman
  module Harness
    # The error of a resource operation. It has a code of the protocol, so the API can send it as
    # a JSON:API error document.
    class ResourceError < StandardError
      attr_reader :code, :pointer

      def initialize(code, message, pointer = nil)
        super(message)
        @code = code
        @pointer = pointer
      end

      def to_document
        Protocol.error_document(code, message, pointer && { "pointer" => pointer })
      end
    end

    # The checks of the bodies and the attributes of the resources. The schemas are a copy of the
    # OpenAPI components and the livery JSON Schema of @foreman-ts/protocol (data/schemas.json),
    # so the checks and the document cannot differ. The checker knows only the keywords that
    # these schemas use.
    module Schema
      FILE = File.expand_path("../../../data/schemas.json", __dir__)
      ISO_TIME = /\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\z/
      FORMATS = {
        "uri" => /\A[a-z][a-z0-9+.-]*:[^\s]+\z/i,
        "uri-reference" => /\A\S*\z/,
        "date-time" => ISO_TIME
      }.freeze

      # The first problem of a check: the keyword, the JSON pointer of the wrong field, the
      # message, and the pointer of the value that has the problem (as the Ajv instancePath).
      Problem = Struct.new(:keyword, :pointer, :message, :instance) do
        def initialize(keyword, pointer, message, instance = pointer) = super
      end

      module_function

      def document = @document ||= JSON.parse(File.read(FILE)).freeze

      # `tool-call` becomes `ToolCall`, as in the OpenAPI document.
      def pascal(type) = type.split("-").map(&:capitalize).join

      def schema(name) = document["schemas"].fetch(name)

      # The relationships of a type: { name => { "type", "many", "read_only" } }.
      def relationships(type)
        @relationships ||= {}
        @relationships[type] ||= schema("#{pascal(type)}Relationships").fetch("properties", {}).to_h do |name, definition|
          data = definition["properties"]["data"]
          many = data["type"] == "array"
          identifier = many ? data["items"] : (data["oneOf"]&.first || data)
          [name, { "type" => identifier["properties"]["type"]["const"], "many" => many,
                   "read_only" => definition["readOnly"] == true }]
        end
      end

      # Checks the body of a create or an update of `type`, and gives its `data`. It refuses an
      # attribute that is not writable (read-only or unknown) and a read-only relationship.
      def check_write(type, body)
        unless body.is_a?(Hash) && body["data"].is_a?(Hash)
          raise ResourceError.new("bad-request", "The body must be a JSON:API document with data.")
        end
        raise ResourceError.new("conflict", "The type must be #{type}.", "/data/type") unless body["data"]["type"] == type

        problem = validate(schema("#{pascal(type)}Write"), body, "")
        raise invalid(problem) if problem

        check_relationships(type, body["data"]["relationships"] || {})
        body["data"]
      end

      # Each relationship of a body must be one that a client can write.
      def check_relationships(type, relationships)
        definitions = relationships(type)
        relationships.each_key do |name|
          pointer = "/data/relationships/#{name}"
          raise ResourceError.new("invalid", "#{name} is not a relationship", pointer) unless definitions.key?(name)
          raise ResourceError.new("invalid", "#{name} is read-only", pointer) if definitions[name]["read_only"]
        end
      end

      # Checks a full set of attributes of `type`: each attribute is there and valid.
      def check_attributes(type, attributes)
        problem = validate(schema("#{pascal(type)}Attributes"), attributes, "/data/attributes")
        raise invalid(problem) if problem

        attributes
      end

      # Checks a value with the livery JSON Schema. Gives the problem, or nil.
      def livery_problem(value)
        problem = validate(document["livery"], value, "")
        problem && "#{problem.instance.empty? ? '/' : problem.instance} #{problem.message}"
      end

      # Checks the arguments of a tool call against the JSON Schema of the tool (ADR 0110,
      # ADR 0193). Gives nil, or the error for the model, in the words of the Node server. It names
      # only the first problem. A schema that this checker cannot read gives no check.
      def tool_arguments_problem(name, schema, arguments)
        return nil unless schema.is_a?(Hash)

        problem = begin
          validate(schema, arguments, "")
        rescue StandardError
          nil
        end
        return nil unless problem

        "The arguments of the tool #{name} are not valid: #{tool_problem(problem)}. " \
          "Correct the arguments and call the tool again."
      end

      def tool_problem(problem)
        where = problem.instance.empty? ? "the arguments" : problem.instance
        property = problem.pointer.split("/").last
        case problem.keyword
        when "required" then "#{where} must have the property \"#{property}\""
        when "additionalProperties" then "#{where} must not have the property \"#{property}\""
        else "#{where} #{problem.message}"
        end
      end

      def invalid(problem)
        field = problem.pointer.split("/").last || ""
        reason = problem.keyword == "additionalProperties" ? "is not writable" : problem.message
        ResourceError.new("invalid", "#{field} #{reason}".strip, problem.pointer)
      end

      # A JSON Schema pattern (a JavaScript RegExp with no flags) as a Ruby pattern. In
      # JavaScript, ^ and $ are the start and the end of the text. In Ruby, they are the start and
      # the end of a line, so the pattern uses \A and \z.
      def pattern(source)
        @patterns ||= {}
        @patterns[source] ||= Regexp.new(source.sub(/\A\^/, "\\A").sub(/(?<!\\)\$\z/, "\\z"))
      end

      def json_type?(type, value)
        case type
        when "null" then value.nil?
        when "boolean" then [true, false].include?(value)
        when "string" then value.is_a?(String)
        when "integer" then whole?(value)
        when "number" then value.is_a?(Numeric)
        when "array" then value.is_a?(Array)
        when "object" then value.is_a?(Hash)
        else false
        end
      end

      def whole?(value) = value.is_a?(Integer) || (value.is_a?(Float) && value.finite? && value == value.floor)

      # JSON equality: true is not 1.
      def same?(left, right)
        return left == right if left.is_a?(Numeric) && right.is_a?(Numeric)

        left.instance_of?(right.class) && left == right
      end

      def referenced(schema) = schema(schema["$ref"].delete_prefix("#/components/schemas/"))

      # The first problem of `value` against `schema`, or nil. The keywords run in the order of
      # Ajv, so the first problem is the same as in the Node server.
      def validate(schema, value, pointer)
        problem = validate(referenced(schema), value, pointer) if schema.key?("$ref")
        problem ||= general_problem(schema, value, pointer)
        problem ||= case value
                    when String then string_problem(schema, value, pointer)
                    when Numeric then number_problem(schema, value, pointer)
                    when Array then array_problem(schema, value, pointer)
                    when Hash then object_problem(schema, value, pointer)
                    end
        problem || combination_problem(schema, value, pointer)
      end

      # The first problem of the keywords type, const and enum, or nil.
      def general_problem(schema, value, pointer)
        type_problem(schema, value, pointer) || value_problem(schema, value, pointer)
      end

      def type_problem(schema, value, pointer)
        return unless schema.key?("type")

        types = Array(schema["type"])
        return if types.any? { |type| json_type?(type, value) }

        Problem.new("type", pointer, "must be #{types.join(',')}")
      end

      def value_problem(schema, value, pointer)
        if schema.key?("const") && !same?(schema["const"], value)
          return Problem.new("const", pointer, "must be equal to constant")
        end
        return unless schema.key?("enum") && schema["enum"].none? { |item| same?(item, value) }

        Problem.new("enum", pointer, "must be equal to one of the allowed values")
      end

      def string_problem(schema, value, pointer)
        if schema.key?("maxLength") && value.length > schema["maxLength"]
          return Problem.new("maxLength", pointer, "must NOT have more than #{schema['maxLength']} characters")
        end
        if schema.key?("minLength") && value.length < schema["minLength"]
          return Problem.new("minLength", pointer, "must NOT have fewer than #{schema['minLength']} characters")
        end

        pattern_problem(schema, value, pointer)
      end

      def pattern_problem(schema, value, pointer)
        if schema.key?("pattern") && !pattern(schema["pattern"]).match?(value)
          return Problem.new("pattern", pointer, "must match pattern \"#{schema['pattern']}\"")
        end

        format = schema["format"] && FORMATS[schema["format"]]
        Problem.new("format", pointer, "must match format \"#{schema['format']}\"") if format && !format.match?(value)
      end

      def number_problem(schema, value, pointer)
        return unless schema.key?("minimum") && value < schema["minimum"]

        Problem.new("minimum", pointer, "must be >= #{schema['minimum']}")
      end

      def array_problem(schema, value, pointer)
        if schema.key?("minItems") && value.length < schema["minItems"]
          return Problem.new("minItems", pointer, "must NOT have fewer than #{schema['minItems']} items")
        end
        return unless schema.key?("items")

        value.each_with_index do |item, index|
          problem = validate(schema["items"], item, "#{pointer}/#{index}")
          return problem if problem
        end
        nil
      end

      def object_problem(schema, value, pointer)
        properties = schema["properties"] || {}
        problem = required_problem(schema, value, pointer) || extra_problem(schema, value, pointer, properties)
        return problem if problem

        properties.each do |name, definition|
          next unless value.key?(name)

          problem = validate(definition, value[name], "#{pointer}/#{name}")
          return problem if problem
        end
        nil
      end

      def required_problem(schema, value, pointer)
        missing = (schema["required"] || []).find { |name| !value.key?(name) }
        return if missing.nil?

        Problem.new("required", "#{pointer}/#{missing}", "must have required property '#{missing}'", pointer)
      end

      def extra_problem(schema, value, pointer, properties)
        return unless schema["additionalProperties"] == false

        extra = value.keys.find { |name| !properties.key?(name) }
        Problem.new("additionalProperties", "#{pointer}/#{extra}", "must NOT have additional properties", pointer) if extra
      end

      def combination_problem(schema, value, pointer)
        (schema["allOf"] || []).each do |part|
          problem = validate(part, value, pointer)
          return problem if problem
        end
        return unless schema.key?("oneOf")

        passing = schema["oneOf"].count { |part| validate(part, value, pointer).nil? }
        Problem.new("oneOf", pointer, "must match exactly one schema in oneOf") unless passing == 1
      end
    end
  end
end

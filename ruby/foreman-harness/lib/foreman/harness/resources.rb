# frozen_string_literal: true

require "monitor"
require "securerandom"
require "erb"
require "time"

module Foreman
  module Harness
    # The resource service: creates, reads, changes and deletes the JSON:API resources of
    # docs/protocol.md in a record store, with the checks of the schemas and the rules of the
    # registry (ADR 0008, ADR 0025). The same rules as Resources and Registry of
    # @foreman-ts/registry.
    class Resources
      TYPES = {
        "session" => "sessions", "turn" => "turns", "message" => "messages", "tool-call" => "tool-calls",
        "tool" => "tools", "rule" => "rules", "skill" => "skills", "agent" => "agents",
        "provider" => "providers", "mcp-server" => "mcp-servers", "hook" => "hooks",
        "livery" => "liveries", "approval" => "approvals", "budget" => "budgets",
        "attachment" => "attachments"
      }.freeze
      REGISTRY_KINDS = %w[tool rule skill agent provider mcp-server hook livery].freeze
      # A credential reference: a scheme and a name, as vault:anthropic. Never a raw key.
      CREDENTIAL_REF = %r{\A[a-z][a-z0-9-]*:[A-Za-z0-9_./-]{1,200}\z}
      NO_USAGE = { "inputTokens" => 0, "outputTokens" => 0, "cacheReadTokens" => 0, "cacheWriteTokens" => 0 }.freeze

      # The value of each writable attribute that a create body can leave out.
      DEFAULTS = {
        "session" => { "title" => nil, "skills" => { "enabled" => [], "disabled" => [] } },
        "turn" => { "mode" => nil },
        "message" => { "parts" => [] },
        "tool-call" => { "arguments" => {} },
        "tool" => { "description" => "", "inputSchema" => { "type" => "object" }, "execution" => "server",
                    "approval" => "ask", "webhookUrl" => nil },
        "rule" => { "body" => "", "triggers" => [] },
        "skill" => { "body" => "", "tools" => [], "triggers" => [], "pinned" => false, "enabled" => true },
        "agent" => { "model" => nil, "instructions" => nil, "config" => {} },
        "provider" => { "baseUrl" => nil, "credentialRef" => nil },
        "mcp-server" => { "url" => nil, "command" => nil, "args" => [] },
        "hook" => { "enabled" => true },
        "approval" => { "answer" => nil },
        "budget" => { "maxInputTokens" => nil, "maxOutputTokens" => nil, "maxCostUsd" => nil, "maxSteps" => nil,
                      "timeoutMs" => nil }
      }.freeze

      # The read-only attributes of a new resource. Only the server sets them.
      CREATED = {
        "session" => lambda do |now|
          { "state" => "idle", "usage" => NO_USAGE.dup, "costUsd" => 0, "createdAt" => now, "updatedAt" => now }
        end,
        "turn" => lambda do |now|
          { "state" => "pending", "humanKind" => nil, "usage" => NO_USAGE.dup, "costUsd" => 0, "createdAt" => now,
            "startedAt" => nil, "endedAt" => nil }
        end,
        "attachment" => ->(now) { { "size" => nil, "url" => nil, "createdAt" => now } },
        "message" => ->(now) { { "createdAt" => now } },
        "tool-call" => lambda do |_|
          { "state" => "proposed", "result" => nil, "error" => nil, "trimmed" => false, "outputHandle" => nil }
        end,
        "skill" => ->(_) { { "version" => 1 } },
        "approval" => ->(_) { { "state" => "pending", "options" => nil } },
        "budget" => ->(_) { { "used" => NO_USAGE.merge("costUsd" => 0, "steps" => 0) } }
      }.freeze

      # The read-only attributes that change on each update.
      UPDATED = {
        "session" => ->(now, _before) { { "updatedAt" => now } },
        "skill" => ->(_now, before) { { "version" => before["version"] + 1 } }
      }.freeze

      class << self
        def plural(type) = TYPES.fetch(type)
        def type_of_plural(plural) = TYPES.key(plural)
        def registry_kind?(type) = REGISTRY_KINDS.include?(type)

        # The path of a collection, or of one resource when `id` is given.
        def path(type, id = nil)
          collection = "#{Protocol::API_BASE}/#{plural(type)}"
          id.nil? ? collection : "#{collection}/#{ERB::Util.url_encode(id)}"
        end
      end

      # `lock` is a Monitor. Hold it to read a record and change it in one step. It is for this
      # process only. The listeners of `on_change` run after a change releases it.
      attr_reader :store, :lock

      def initialize(store: MemoryStore.new, clock: -> { Time.now }, ids: -> { SecureRandom.uuid })
        @store = store
        @clock = clock
        @ids = ids
        @listeners = []
        @lock = Monitor.new
      end

      # The current time, as ISO 8601 with milliseconds.
      def now = @clock.call.utc.iso8601(3)

      # Calls the block after each change with { op:, type:, id:, record: }. The record of a
      # delete is the record before the delete.
      def on_change(&listener) = @listeners << listener

      # The resources of `type`. With `filter` ({ relationship => id }), only the resources with
      # those relationships.
      def list(type, filter = {}) = page(type, filter)[0]

      # A page of the resources of `type`: [records, the cursor of the next page or nil]. A store
      # with `query` filters in its database (ADR 0132); else the filter runs here.
      def page(type, filter = {}, after: nil, limit: nil)
        return @store.query(type, filter: filter, after: after, limit: limit) if @store.respond_to?(:query)

        MemoryStore.select(@store.list(type), filter, after, limit)
      end

      def get(type, id) = @store.get(type, id)

      # The resource, or a `not-found` error.
      def find(type, id)
        get(type, id) || raise(ResourceError.new("not-found", "No #{type} has the id #{id}."))
      end

      # Creates a resource from a JSON:API body (a client request).
      def create(type, body)
        data = Schema.check_write(type, body)
        record = @lock.synchronize do
          if data.key?("id") && @store.get(type, data["id"])
            raise ResourceError.new("conflict", "A #{type} with the id #{data['id']} exists.", "/data/id")
          end

          keep(new_record(type, data), nil)
        end
        emit(:create, record)
        record
      end

      # Creates a resource from trusted data (the server). It can set the read-only attributes.
      def insert(type, data)
        record = @lock.synchronize { keep(new_record(type, data), nil) }
        emit(:create, record)
        record
      end

      # Changes a resource from a JSON:API body (a client request).
      def update(type, id, body)
        data = Schema.check_write(type, body)
        raise ResourceError.new("conflict", "The id must be #{id}.", "/data/id") if data.key?("id") && data["id"] != id

        patch(type, id, data["attributes"] || {}, data["relationships"])
      end

      # Changes a resource from trusted data (the server). It can set the read-only attributes.
      def patch(type, id, attributes, relationships = nil)
        record = @lock.synchronize do
          before = find(type, id)
          updated = UPDATED[type]&.call(now, before["attributes"]) || {}
          changed = { "type" => type, "id" => id,
                      "attributes" => Schema.check_attributes(type, before["attributes"].merge(attributes).merge(updated)),
                      "relationships" => before["relationships"].merge(relationships || {}) }
          keep(changed, before)
        end
        emit(:update, record)
        record
      end

      # Deletes a resource. False when no resource has this id.
      def delete(type, id)
        record, deleted = @lock.synchronize { [@store.get(type, id), @store.delete(type, id)] }
        emit(:delete, record) if deleted
        deleted
      end

      private

      def new_record(type, data)
        attributes = DEFAULTS.fetch(type, {}).merge(CREATED.fetch(type, ->(_) { {} }).call(now))
                             .merge(data["attributes"] || {})
        { "type" => type, "id" => data["id"] || @ids.call, "attributes" => Schema.check_attributes(type, attributes),
          "relationships" => data["relationships"] || {} }
      end

      def emit(op, record)
        change = { op: op.to_s, type: record["type"], id: record["id"], record: record }
        @listeners.each { |listener| listener.call(change) }
      end

      # The identifiers of a relationship value: { "data" => … } with one, many or none.
      def identifiers(value)
        return [] unless value.is_a?(Hash)

        Array(value["data"].is_a?(Array) ? value["data"] : [value["data"]].compact).select do |item|
          item.is_a?(Hash) && item["type"].is_a?(String) && item["id"].is_a?(String)
        end
      end

      # Each identifier must name a resource that exists.
      def check_identifiers(name, items)
        items.each do |identifier|
          next if TYPES.key?(identifier["type"]) && @store.get(identifier["type"], identifier["id"])

          raise ResourceError.new("invalid", "No #{identifier['type']} has the id #{identifier['id']}.",
                                  "/data/relationships/#{name}")
        end
      end

      # Checks and keeps a record. The caller holds the lock.
      def keep(record, before)
        record["relationships"].each do |name, value|
          kept = before ? identifiers(before["relationships"][name]).map { |item| item.values_at("type", "id") } : []
          check_identifiers(name, identifiers(value).reject { |item| kept.include?(item.values_at("type", "id")) })
        end
        registry_rules(record, before) if self.class.registry_kind?(record["type"])
        @store.put(record)
        record
      end

      def invalid(field, message) = ResourceError.new("invalid", message, "/data/attributes/#{field}")

      def registry_rules(record, before)
        check_unique_name(record, before)
        type = record["type"]
        attributes = record["attributes"]
        case type
        when "tool" then check_tool(attributes)
        when "provider" then check_provider(attributes)
        when "mcp-server" then check_mcp_server(attributes)
        when "livery" then check_livery(attributes)
        end
      end

      def check_unique_name(record, before)
        type = record["type"]
        name = record["attributes"]["name"]
        return unless name.is_a?(String)
        return if before && before["attributes"]["name"] == name
        return unless @store.list(type).any? { |other| other["id"] != record["id"] && other["attributes"]["name"] == name }

        raise ResourceError.new("conflict", "A #{type} with the name #{name} exists.", "/data/attributes/name")
      end

      def check_tool(attributes)
        return unless attributes["execution"] == "webhook" && blank?(attributes["webhookUrl"])

        raise invalid("webhookUrl", "A webhook tool needs a webhookUrl.")
      end

      def check_provider(attributes)
        ref = attributes["credentialRef"]
        return if ref.nil? || CREDENTIAL_REF.match?(ref)

        raise invalid("credentialRef", "A credentialRef names a secret, as vault:<name>. It is never the secret.")
      end

      def check_mcp_server(attributes)
        if attributes["transport"] == "stdio" && blank?(attributes["command"])
          raise invalid("command", "A stdio MCP server needs a command.")
        end
        return unless attributes["transport"] == "streamable-http" && blank?(attributes["url"])

        raise invalid("url", "A Streamable HTTP MCP server needs a url.")
      end

      def check_livery(attributes)
        problem = Schema.livery_problem(attributes["document"])
        raise invalid("document", "The livery is not valid: #{problem}") if problem
      end

      def blank?(value) = value.nil? || value == ""
    end
  end
end

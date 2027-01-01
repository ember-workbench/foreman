# frozen_string_literal: true

require "json"
require "time"

module Foreman
  module Harness
    # The bridge between the session events and Dovetail (ADR 0010, ADR 0026). The room of a
    # session is `session:<id>`. A server event is a `foreman-event` resource in the store feed
    # of the room. A client sends a `tool.result` as a Dovetail write of the same resource type.
    # The bridge checks each event with parse_event, the trust boundary.
    #
    #   bridge = Foreman::Harness::Bridge.new(resources: resources, authorize: authorize)
    #   server = Dovetail::Server.new(authenticate: authenticate, **bridge.dovetail_hooks)
    #   bridge.server = server
    #   bridge.track(resources)  # sends the changed resources of each session to its room
    class Bridge
      EVENT_TYPE = "foreman-event"
      SESSION_TYPES = %w[session turn message tool-call approval].freeze

      def self.session_room(session_id) = "session:#{session_id}"

      # The session id of a room, or nil for a room that is not a session room.
      def self.session_of_room(room)
        room.is_a?(String) && room.start_with?("session:") && room.length > 8 ? room[8..] : nil
      end

      # The Dovetail server. Set it after you make the server with `dovetail_hooks`.
      attr_writer :server

      # `authorize(principal, action, resource)` is the hook of the API: the bridge calls it with
      # the action "join" or "send" and the session. `fallback_authorize(user, room, action)` and
      # `fallback_write(write)` get the rooms that are not session rooms, for a host that has its
      # own Dovetail rooms.
      def initialize(resources:, authorize: ->(*) { true }, server: nil, clock: -> { Time.now },
                     fallback_authorize: nil, fallback_write: nil)
        @resources = resources
        @authorize = authorize
        @server = server
        @clock = clock
        @fallback_authorize = fallback_authorize
        @fallback_write = fallback_write
        @seq = Hash.new(0)
        @pending = {}
        @listeners = []
        @lock = Mutex.new
      end

      # The hooks of the Dovetail server: `authorize` and `handle_write`.
      def dovetail_hooks = { authorize: method(:authorize_room), handle_write: method(:handle_write) }

      # Calls the block with each event that the bridge sends or gets.
      def on_event(&listener) = @listeners << listener

      # The Dovetail `authorize` hook. A client joins only the room of a session that exists.
      def authorize_room(user, room, action)
        session_id = self.class.session_of_room(room)
        return @fallback_authorize ? @fallback_authorize.call(user, room, action) : false if session_id.nil?
        return false if user.nil? || @resources.get("session", session_id).nil?

        verb = action == "join" ? "join" : "send"
        @authorize.call(user, verb, { "type" => "session", "id" => session_id }) ? true : false
      end

      # Sends a server event to the room of a session. `body` is the event with no `v`,
      # `session`, `seq` and `at`. Gives the full event.
      def emit(session_id, body)
        event = @lock.synchronize { next_event(session_id, body) }
        server.publish(self.class.session_room(session_id), event_document(event, "#{session_id}:#{event['seq']}"))
        @listeners.each { |listener| listener.call(event) }
        event
      end

      # Sends a changed resource of a session to the store feed of its room.
      def publish_record(session_id, record)
        data = { "type" => record["type"], "id" => record["id"], "attributes" => record["attributes"],
                 "relationships" => relationships_of(record["relationships"] || {}) }
        server.publish(self.class.session_room(session_id), { "data" => data })
      end

      # Sends the delete of a resource of a session to its room.
      def remove_record(session_id, type, id)
        server.remove(self.class.session_room(session_id), { "type" => type, "id" => id })
      end

      # Sends each change of the session, turn, message, tool-call and approval resources to the
      # room of their session.
      def track(resources)
        resources.on_change do |change|
          next unless SESSION_TYPES.include?(change[:type])

          record = change[:record]
          session_id = session_of(record)
          next if session_id.nil?

          change[:op] == "delete" ? remove_record(session_id, record["type"], record["id"]) : publish_record(session_id, record)
        end
      end

      # Asks the clients of a session to run a tool (a `tool.call` event), and waits for the
      # first `tool.result`. The wait ends with an error after `timeout` seconds.
      def request_client_tool(session_id, call, timeout:)
        queue = Queue.new
        @lock.synchronize { @pending[call["toolCall"]] = { session: session_id, queue: queue } }
        emit(session_id, { "type" => "tool.call" }.merge(call))
        queue.pop(timeout: timeout) ||
          { "ok" => false, "error" => { "message" => "No client ran the tool in time.", "code" => "timeout" } }
      ensure
        @lock.synchronize { @pending.delete(call["toolCall"]) }
      end

      # The number of client tool calls that wait for a result.
      def pending_tool_calls = @lock.synchronize { @pending.size }

      # The Dovetail `handle_write` hook. A session room takes only the tool.result events of
      # its session, for a tool call that waits.
      def handle_write(write)
        session_id = self.class.session_of_room(write[:room])
        if session_id.nil?
          return @fallback_write ? @fallback_write.call(write) : reject(422, "This room takes no writes.")
        end

        event, refusal = parse_write(write[:op], session_id)
        return refusal if refusal

        pending = claim_pending(event["toolCall"], session_id)
        return reject(409, "No tool call of this session waits for this result.") if pending.nil?

        @listeners.each { |listener| listener.call(event) }
        pending[:queue] << (event["ok"] ? event.slice("ok", "result") : event.slice("ok", "error"))
        { ok: true, document: event_document(event, "#{session_id}:result:#{event['toolCall']}") }
      end

      private

      # The full event with the next `seq` of the session. The caller holds the lock.
      def next_event(session_id, body)
        seq = @seq[session_id]
        envelope = { "v" => Protocol::PROTOCOL_VERSION, "session" => session_id, "seq" => seq,
                     "at" => @clock.call.utc.iso8601(3) }
        parsed = Events.parse_event(body.merge(envelope), from: :server)
        unless parsed[:ok]
          raise ArgumentError, "bridge: the server made an event that is not valid: " \
                               "#{parsed[:error][:path]} #{parsed[:error][:message]}"
        end
        @seq[session_id] = seq + 1
        parsed[:event]
      end

      # Takes the waiting tool call of the session out of the list. Gives nil when none waits.
      def claim_pending(tool_call, session_id)
        @lock.synchronize do
          found = @pending[tool_call]
          @pending.delete(tool_call) if found && found[:session] == session_id
        end
      end

      # Checks the write of a session room. Gives [event, nil], or [nil, the refusal].
      def parse_write(op, session_id)
        return [nil, reject(422, "A session room takes only events.")] unless op["op"] == "upsert"

        data = op["document"]["data"]
        return [nil, reject(422, "A write must be one #{EVENT_TYPE} resource.")] unless event_resource?(data)

        parsed = Events.parse_event(data["attributes"]["event"], from: :client)
        unless parsed[:ok]
          return [nil, reject(422, "The event is not valid: #{parsed[:error][:path]} #{parsed[:error][:message]}")]
        end

        event = parsed[:event]
        unless event["type"] == "tool.result" && event["session"] == session_id
          return [nil, reject(422, "The event must be a tool.result of the session of the room.")]
        end

        [event, nil]
      end

      def event_resource?(data) = data.is_a?(Hash) && data["type"] == EVENT_TYPE && data["attributes"].is_a?(Hash)

      def server = @server.respond_to?(:call) ? @server.call : @server

      def reject(status, title) = { ok: false, status: status, errors: [{ "status" => status.to_s, "title" => title }] }

      def event_document(event, id) = { "data" => { "type" => EVENT_TYPE, "id" => id, "attributes" => { "event" => event } } }

      def related(record, name)
        data = (record["relationships"] || {}).dig(name, "data")
        data.is_a?(Hash) ? data["id"] : nil
      end

      # The session of a session, turn, message, tool-call or approval record.
      def session_of(record)
        case record["type"]
        when "session" then record["id"]
        when "turn" then related(record, "session")
        else
          turn_id = related(record, "turn")
          turn = turn_id && @resources.get("turn", turn_id)
          turn && related(turn, "session")
        end
      end

      # The type and the ID of a resource identifier, or nil for another value.
      def identifier_of(item)
        item.slice("type", "id") if item.is_a?(Hash) && item["type"].is_a?(String) && item["id"].is_a?(String)
      end

      # The relationships of a resource, in the Dovetail form: only the `data` of each one.
      def relationships_of(relationships)
        relationships.each_with_object({}) do |(name, relationship), out|
          next unless relationship.is_a?(Hash)

          data = relationship["data"]
          links = data.is_a?(Array) ? data.filter_map { |item| identifier_of(item) } : data && identifier_of(data)
          out[name] = { "data" => links }
        end
      end
    end
  end
end

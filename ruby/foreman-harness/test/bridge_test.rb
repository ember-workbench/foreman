# frozen_string_literal: true

require_relative "test_helper"
require "dovetail"

# The bridge between the session events and Dovetail (ADR 0026), on a real Dovetail server
# with a wire in memory.
class BridgeTest < Minitest::Test
  H = Foreman::Harness
  NOW = Time.utc(2026, 12, 4, 10, 0, 0)

  # A wire in memory: it keeps each frame that the server sends.
  class Wire
    attr_reader :frames

    def initialize = @frames = []
    def send_text(text) = @frames << JSON.parse(text)
    def close(*) = nil
    def take = @frames.shift
  end

  def setup
    @refused = []
    @resources = H::Resources.new
    @bridge = H::Bridge.new(
      resources: @resources,
      authorize: ->(principal, action, resource) { !@refused.include?([principal["id"], action, resource]) },
      clock: -> { NOW }
    )
    @server = Dovetail::Server.new(authenticate: ->(token) { token == "good" ? { "id" => "u1" } : nil },
                                   **@bridge.dovetail_hooks)
    @bridge.server = @server
    @session = @resources.create("session", { "data" => { "type" => "session", "attributes" => { "mode" => "strict" } } })
    @room = "session:#{@session['id']}"
  end

  def connect(token = "good")
    wire = Wire.new
    connection = @server.connect(wire)
    connection.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => token }))
    wire.take
    [connection, wire]
  end

  def join(room = @room)
    connection, wire = connect
    connection.receive(JSON.generate({ "type" => "join", "id" => "j1", "room" => room }))
    [connection, wire, wire.take]
  end

  def test_the_room_of_a_session
    assert_equal "session:s1", H::Bridge.session_room("s1")
    assert_equal "s1", H::Bridge.session_of_room("session:s1")
    assert_nil H::Bridge.session_of_room("session:")
    assert_nil H::Bridge.session_of_room("note:1")
  end

  def test_a_client_joins_only_the_room_of_a_session_that_exists_and_that_it_may_join
    assert_equal "ack", join[2]["type"]
    assert_equal "forbidden", join("session:missing")[2]["code"]
    assert_equal "forbidden", join("note:1")[2]["code"]
    @refused << ["u1", "join", { "type" => "session", "id" => @session["id"] }]
    assert_equal "forbidden", join[2]["code"]
  end

  def test_a_host_can_give_the_rooms_that_are_not_session_rooms_to_its_own_hooks
    bridge = H::Bridge.new(resources: @resources, fallback_authorize: ->(_user, room, _action) { room == "note:1" })
    assert bridge.authorize_room({ "id" => "u1" }, "note:1", "join")
    refute bridge.authorize_room({ "id" => "u1" }, "note:2", "join")
  end

  def test_emit_sends_each_event_in_the_feed_of_the_room_with_its_seq
    _, wire, = join
    first = @bridge.emit(@session["id"], { "type" => "token.delta", "turn" => "t1", "message" => "m1", "text" => "Hi" })
    second = @bridge.emit(@session["id"], { "type" => "notification", "kind" => "run-done", "title" => "Done" })
    assert_equal [0, 1], [first["seq"], second["seq"]]
    assert_equal "2026-12-04T10:00:00.000Z", first["at"]
    frame = wire.take
    assert_equal ["feed", @room], frame.values_at("type", "room")
    data = frame["ops"][0]["document"]["data"]
    assert_equal ["foreman-event", "#{@session['id']}:0", first], [data["type"], data["id"], data["attributes"]["event"]]
    assert_equal 1, wire.take["ops"][0]["document"]["data"]["attributes"]["event"]["seq"]
  end

  def test_emit_refuses_an_event_that_is_not_valid
    error = assert_raises(ArgumentError) { @bridge.emit(@session["id"], { "type" => "machine", "machine" => "robot" }) }
    assert_match(/machine/, error.message)
    assert_raises(ArgumentError) do
      @bridge.emit(@session["id"], { "type" => "tool.result", "toolCall" => "c1", "ok" => true, "result" => 1 })
    end
  end

  def test_the_bridge_sends_the_changed_resources_of_a_session_to_its_room
    @bridge.track(@resources)
    _, wire, = join
    session = { "data" => { "type" => "session", "id" => @session["id"] } }
    turn = @resources.create("turn", { "data" => { "type" => "turn", "attributes" => { "author" => "user", "authorId" => "u1" },
                                                   "relationships" => { "session" => session } } })
    of_turn = { "turn" => { "data" => { "type" => "turn", "id" => turn["id"] } } }
    message = @resources.insert("message", { "attributes" => { "role" => "user" }, "relationships" => of_turn })
    document = wire.take["ops"][0]["document"]["data"]
    assert_equal ["turn", turn["id"], "user"], [document["type"], document["id"], document["attributes"]["author"]]
    assert_equal({ "session" => { "data" => { "type" => "session", "id" => @session["id"] } } }, document["relationships"])
    assert_equal ["message", message["id"]], wire.take["ops"][0]["document"]["data"].values_at("type", "id")
    @resources.delete("message", message["id"])
    assert_equal({ "op" => "delete", "ref" => { "type" => "message", "id" => message["id"] } }, wire.take["ops"][0])
    @resources.create("tool", { "data" => { "type" => "tool", "attributes" => { "name" => "echo" } } })
    assert_nil wire.take
  end

  def tool_result(fields = {})
    event = { "v" => 1, "session" => @session["id"], "seq" => 0, "at" => "2026-12-04T10:00:00.000Z",
              "type" => "tool.result", "toolCall" => "c1", "ok" => true, "result" => { "lat" => 1 } }.merge(fields)
    { "op" => "upsert",
      "document" => { "data" => { "type" => "foreman-event", "id" => "x", "attributes" => { "event" => event } } } }
  end

  def write(connection, wire, op)
    connection.receive(JSON.generate({ "type" => "write", "id" => "w1", "room" => @room, "op" => op }))
    wire.take
  end

  def test_a_client_tool_runs_in_the_client_and_the_first_result_wins
    connection, wire, = join
    result = nil
    waiter = Thread.new do
      result = @bridge.request_client_tool(@session["id"], { "toolCall" => "c1", "turn" => "t1", "name" => "getLocation",
                                                             "arguments" => {} }, timeout: 5)
    end
    Thread.pass until @bridge.pending_tool_calls == 1
    call = wire.take["ops"][0]["document"]["data"]["attributes"]["event"]
    assert_equal ["tool.call", "c1", "getLocation"], call.values_at("type", "toolCall", "name")
    ack = write(connection, wire, tool_result)
    waiter.join
    assert_equal "ack", ack["type"]
    assert_equal({ "ok" => true, "result" => { "lat" => 1 } }, result)
    assert_equal({ "type" => "reject", "ref" => "w1", "status" => 409 },
                 write(connection, wire, tool_result).slice("type", "ref", "status"))
  end

  def test_a_client_tool_that_no_client_runs_ends_with_an_error
    result = @bridge.request_client_tool(@session["id"], { "toolCall" => "c2", "turn" => "t1", "name" => "x", "arguments" => {} },
                                         timeout: 0.01)
    assert_equal({ "ok" => false, "error" => { "message" => "No client ran the tool in time.", "code" => "timeout" } }, result)
    assert_equal 0, @bridge.pending_tool_calls
  end

  def test_the_bridge_refuses_a_write_that_is_not_a_tool_result_of_the_session
    connection, wire, = join
    assert_equal 422, write(connection, wire, { "op" => "delete", "ref" => { "type" => "foreman-event", "id" => "x" } })["status"]
    other = { "op" => "upsert", "document" => { "data" => { "type" => "note", "id" => "1" } } }
    assert_equal 422, write(connection, wire, other)["status"]
    assert_equal 422, write(connection, wire, tool_result("session" => "other"))["status"]
    assert_equal 422, write(connection, wire, tool_result("ok" => "yes"))["status"]
    @refused << ["u1", "send", { "type" => "session", "id" => @session["id"] }]
    assert_equal "forbidden", write(connection, wire, tool_result)["code"]
  end

  def test_on_event_gets_the_events_that_the_bridge_sends_and_gets
    events = []
    @bridge.on_event { |event| events << event["type"] }
    @bridge.emit(@session["id"], { "type" => "error", "code" => "x", "message" => "y" })
    assert_equal ["error"], events
  end

  def test_a_room_that_is_not_a_session_room_goes_to_the_fallback
    refused = @bridge.handle_write({ room: "lobby", op: {} })
    assert_equal [false, 422, "This room takes no writes."], [refused[:ok], refused[:status], refused[:errors][0]["title"]]
    writes = []
    bridge = H::Bridge.new(resources: @resources, server: -> { @server }, fallback_write: ->(write) { writes << write[:room] })
    bridge.handle_write({ room: "lobby", op: {} })
    assert_equal ["lobby"], writes
  end

  def test_a_write_must_be_one_event_resource
    [nil, [], { "type" => "tool" }, { "type" => "tool", "attributes" => {} }, { "type" => "foreman-event" }].each do |data|
      result = @bridge.handle_write({ room: @room, op: { "op" => "upsert", "document" => { "data" => data } } })
      assert_equal "A write must be one foreman-event resource.", result[:errors][0]["title"]
    end
  end

  def test_the_feed_has_only_the_identifiers_of_a_relationship
    server = Object.new
    published = []
    server.define_singleton_method(:publish) { |room, document| published << [room, document["data"]["relationships"]] }
    bridge = H::Bridge.new(resources: @resources, server: server)
    one = { "type" => "turn", "id" => "t1" }
    bridge.publish_record("s1", { "type" => "message", "id" => "m1", "attributes" => {}, "relationships" => {
                            "turn" => { "data" => one.merge("meta" => 1) }, "none" => { "data" => nil }, "bad" => 4,
                            "text" => { "data" => "x" },
                            "many" => { "data" => [one, { "type" => "turn" }, { "id" => "t2" }, 5] }
                          } })
    assert_equal [["session:s1", { "turn" => { "data" => one }, "none" => { "data" => nil }, "text" => { "data" => nil },
                                   "many" => { "data" => [one] } }]], published
  end
end

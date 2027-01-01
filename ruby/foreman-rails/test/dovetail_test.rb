# frozen_string_literal: true

require_relative "test_helper"
require "action_cable/channel/test_case"

# The session events over ActionCable through Dovetail (ADR 0026, ADR 0050).
class DovetailTest < Minitest::Test
  include ForemanTest

  def setup
    reset_foreman
    Foreman::Rails.install_dovetail
    @session = create("session", { "mode" => "strict" })[2]["data"]["id"]
  end

  def connect(token = "conformance")
    wire = Wire.new
    connection = Dovetail::Rails.server.connect(wire)
    connection.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => token }))
    wire.take
    [connection, wire]
  end

  def join(room)
    connection, wire = connect
    connection.receive(JSON.generate({ "type" => "join", "id" => "j1", "room" => room }))
    [connection, wire, wire.take]
  end

  def test_a_client_joins_the_room_of_a_session_with_the_token_of_the_api
    assert_equal "ack", join("session:#{@session}")[2]["type"]
    assert_equal "forbidden", join("session:missing")[2]["code"]
    wire = Wire.new
    Dovetail::Rails.server.connect(wire).receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => "bad" }))
    assert_equal "unauthorized", wire.take["code"]
  end

  def test_a_change_of_a_session_goes_to_its_room
    _, wire, = join("session:#{@session}")
    request("PATCH", "/foreman/sessions/#{@session}",
            body: { "data" => { "type" => "session", "attributes" => { "title" => "New" } } })
    data = wire.take["ops"][0]["document"]["data"]
    assert_equal ["session", @session, "New"], [data["type"], data["id"], data["attributes"]["title"]]
  end

  def test_the_bridge_emits_events_in_the_room
    _, wire, = join("session:#{@session}")
    Foreman::Rails.bridge.emit(@session, { "type" => "token.delta", "turn" => "t1", "message" => "m1", "text" => "Hi" })
    assert_equal "token.delta", wire.take["ops"][0]["document"]["data"]["attributes"]["event"]["type"]
  end

  def test_the_rooms_of_the_host_keep_the_hooks_of_the_host
    reset_foreman
    Dovetail::Rails.config.authorize = ->(_user, room, _action) { room == "note:1" }
    Foreman::Rails.install_dovetail
    assert_equal "ack", join("note:1")[2]["type"]
    assert_equal "forbidden", join("note:2")[2]["code"]
  end

  def test_the_channel_streams_the_room_of_the_session
    reset_foreman(cable: true)
    Foreman::Rails.install_dovetail
    @session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    # Real streams, as in Dovetail's own channel spec: the pubsub calls the success callback at
    # once, and the stub connection, which has no worker pool, runs the work at once.
    pubsub = ActionCable.server.pubsub
    pubsub.define_singleton_method(:subscribe) { |*, on_success| on_success&.call }
    pubsub.define_singleton_method(:unsubscribe) { |*| nil }
    connection = ActionCable::Channel::ConnectionStub.new
    connection.define_singleton_method(:worker_pool) { InlinePool }
    channel = Dovetail::Channel.new(connection, "{}", {})
    channel.subscribe_to_channel
    channel.receive({ "frame" => JSON.generate({ "type" => "hello", "versions" => [1], "token" => "conformance" }) })
    channel.receive({ "frame" => JSON.generate({ "type" => "join", "id" => "j1", "room" => "session:#{@session}" }) })
    frames = connection.transmissions.filter_map { |t| t["message"] && JSON.parse(t["message"]["frame"]) }
    assert_equal(%w[welcome ack], frames.map { |f| f["type"] })
    assert_equal ["dovetail:session:#{@session}"], channel.__send__(:streams).keys
  ensure
    channel&.unsubscribe_from_channel
    pubsub&.singleton_class&.remove_method(:subscribe, :unsubscribe)
  end

  # A worker pool that runs each job at once, on the calling thread.
  module InlinePool
    def self.async_invoke(receiver, method, *, **) = receiver.public_send(method, *)
  end
end

# frozen_string_literal: true

require_relative "test_helper"

class ResourcesTest < Minitest::Test
  H = Foreman::Harness
  NOW = Time.utc(2026, 12, 4, 10, 0, 0)

  def setup
    @count = 0
    @changes = []
    @resources = H::Resources.new(store: H::MemoryStore.new, clock: -> { NOW }, ids: -> { "id-#{@count += 1}" })
    @resources.on_change { |change| @changes << change }
  end

  def body(type, attributes = {}, relationships: nil, id: nil)
    data = { "type" => type, "attributes" => attributes }
    data["relationships"] = relationships if relationships
    data["id"] = id if id
    { "data" => data }
  end

  def refused(code, pointer = nil, &)
    error = assert_raises(H::ResourceError, &)
    assert_equal code, error.code
    assert_equal pointer, error.pointer if pointer
    error
  end

  def test_the_types_and_their_plurals
    assert_equal 15, H::Resources::TYPES.length
    assert_equal "mcp-servers", H::Resources.plural("mcp-server")
    assert_equal "tool-call", H::Resources.type_of_plural("tool-calls")
    assert_nil H::Resources.type_of_plural("nope")
    assert H::Resources.registry_kind?("livery")
    refute H::Resources.registry_kind?("session")
    assert_equal "/foreman/tool-calls/a%20b", H::Resources.path("tool-call", "a b")
  end

  def test_create_sets_the_defaults_and_the_read_only_attributes
    session = @resources.create("session", body("session", { "mode" => "strict" }))
    assert_equal({ "type" => "session", "id" => "id-1",
                   "attributes" => { "title" => nil, "skills" => { "enabled" => [], "disabled" => [] },
                                     "mode" => "strict", "state" => "idle",
                                     "usage" => H::Resources::NO_USAGE, "costUsd" => 0,
                                     "createdAt" => "2026-12-04T10:00:00.000Z",
                                     "updatedAt" => "2026-12-04T10:00:00.000Z" },
                   "relationships" => {} }, session)
    assert_equal session, @resources.find("session", "id-1")
    assert_equal([{ op: "create", type: "session", id: "id-1" }], @changes.map { |c| c.slice(:op, :type, :id) })
    assert_equal session, @changes.last[:record]
  end

  def test_create_needs_each_required_attribute
    refused("invalid", "/data/attributes/mode") { @resources.create("session", body("session")) }
  end

  def test_create_refuses_an_id_that_exists
    @resources.create("tool", body("tool", { "name" => "a" }, id: "t1"))
    refused("conflict", "/data/id") { @resources.create("tool", body("tool", { "name" => "b" }, id: "t1")) }
  end

  def test_update_merges_and_counts_the_version_of_a_skill
    @resources.create("skill", body("skill", { "name" => "deploy", "description" => "Deploys." }))
    skill = @resources.update("skill", "id-1", body("skill", { "pinned" => true }))
    assert_equal 2, skill["attributes"]["version"]
    assert skill["attributes"]["pinned"]
    refused("conflict", "/data/id") { @resources.update("skill", "id-1", body("skill", {}, id: "other")) }
    refused("not-found") { @resources.update("skill", "nope", body("skill", {})) }
  end

  def test_a_relationship_must_name_a_resource_that_exists
    session = @resources.create("session", body("session", { "mode" => "strict" }))
    refused("invalid", "/data/relationships/session") do
      @resources.create("turn", body("turn", { "author" => "user", "authorId" => "u1" },
                                     relationships: { "session" => { "data" => { "type" => "session", "id" => "nope" } } }))
    end
    turn = @resources.create("turn", body("turn", { "author" => "user", "authorId" => "u1" },
                                          relationships: { "session" => { "data" => { "type" => "session",
                                                                                      "id" => session["id"] } } }))
    assert_equal([turn["id"]], @resources.list("turn", { "session" => session["id"] }).map { |t| t["id"] })
    assert_equal [], @resources.list("turn", { "session" => "other" })
  end

  def test_the_registry_rules
    @resources.create("tool", body("tool", { "name" => "echo" }))
    refused("conflict", "/data/attributes/name") { @resources.create("tool", body("tool", { "name" => "echo" })) }
    refused("invalid", "/data/attributes/webhookUrl") do
      @resources.create("tool", body("tool", { "name" => "hook", "execution" => "webhook" }))
    end
    refused("invalid", "/data/attributes/credentialRef") do
      @resources.create("provider", body("provider", { "name" => "p", "kind" => "openai", "credentialRef" => "sk-123" }))
    end
    refused("invalid", "/data/attributes/command") do
      @resources.create("mcp-server", body("mcp-server", { "name" => "m", "transport" => "stdio" }))
    end
    refused("invalid", "/data/attributes/url") do
      @resources.create("mcp-server", body("mcp-server", { "name" => "m", "transport" => "streamable-http" }))
    end
    error = refused("invalid", "/data/attributes/document") do
      @resources.create("livery", body("livery", { "name" => "l", "document" => {} }))
    end
    assert_match(/The livery is not valid/, error.message)
  end

  def test_a_registry_resource_keeps_its_name_and_cannot_take_the_name_of_another
    @resources.create("tool", body("tool", { "name" => "echo" }))
    second = @resources.create("tool", body("tool", { "name" => "ping" }))
    kept = @resources.update("tool", second["id"], body("tool", { "name" => "ping", "description" => "Pings." }))
    assert_equal "Pings.", kept["attributes"]["description"]
    refused("conflict", "/data/attributes/name") { @resources.update("tool", second["id"], body("tool", { "name" => "echo" })) }
    @resources.create("provider", body("provider", { "name" => "echo", "kind" => "openai" }))
  end

  def test_delete
    @resources.create("rule", body("rule", { "name" => "r" }))
    assert @resources.delete("rule", "id-1")
    refute @resources.delete("rule", "id-1")
    assert_nil @resources.get("rule", "id-1")
    assert_equal({ op: "delete", type: "rule", id: "id-1" }, @changes.last.slice(:op, :type, :id))
    assert_equal "r", @changes.last[:record]["attributes"]["name"]
  end

  def test_patch_sets_read_only_attributes_for_the_server
    @resources.create("session", body("session", { "mode" => "strict" }))
    assert_equal "closed", @resources.patch("session", "id-1", { "state" => "closed" })["attributes"]["state"]
    refused("invalid", "/data/attributes/state") { @resources.patch("session", "id-1", { "state" => "lost" }) }
  end

  def test_insert_takes_trusted_data
    call = @resources.insert("tool-call", { "attributes" => { "name" => "echo", "state" => "running" } })
    assert_equal "running", call["attributes"]["state"]
    assert_nil call["attributes"]["result"]
  end

  # A store whose reads take some time, so two changes can come at the same time.
  class SlowStore < H::MemoryStore
    def get(type, id) = super.tap { sleep 0.02 }
    def list(type) = super.tap { sleep 0.02 }
  end

  def at_the_same_time(*works) = works.map { |work| Thread.new(&work) }.map(&:value)

  def test_two_changes_at_the_same_time_both_stay
    resources = H::Resources.new(store: SlowStore.new)
    tool = resources.insert("tool", { "attributes" => { "name" => "echo" } })
    at_the_same_time(-> { resources.patch("tool", tool["id"], { "description" => "Says it." }) },
                     -> { resources.patch("tool", tool["id"], { "approval" => "auto" }) })
    assert_equal ["Says it.", "auto"], resources.get("tool", tool["id"])["attributes"].values_at("description", "approval")
  end

  def test_two_creates_with_one_id_or_one_name_give_one_conflict
    resources = H::Resources.new(store: SlowStore.new)
    [{ "id" => "r1" }, { "attributes" => { "name" => "style" } }].each_with_index do |same, index|
      results = at_the_same_time(*[0, 1].map do |number|
        lambda do
          name = "rule-#{index}-#{number}"
          data = { "type" => "rule", "attributes" => { "name" => name } }.merge(same)
          resources.create("rule", { "data" => data }) && "created"
        rescue H::ResourceError => e
          e.code
        end
      end)
      assert_equal %w[conflict created], results.sort
    end
  end

  def test_a_resource_changes_when_its_related_resource_is_gone
    provider = @resources.insert("provider", { "attributes" => { "name" => "local", "kind" => "ollama" } })
    reference = { "data" => { "type" => "provider", "id" => provider["id"] } }
    agent = @resources.insert("agent", { "attributes" => { "name" => "helper", "kind" => "loop" },
                                         "relationships" => { "provider" => reference } })
    @resources.delete("provider", provider["id"])
    assert_equal "m", @resources.patch("agent", agent["id"], { "model" => "m" })["attributes"]["model"]
    gone = { "data" => { "type" => "provider", "id" => "gone" } }
    error = assert_raises(H::ResourceError) { @resources.patch("agent", agent["id"], {}, { "provider" => gone }) }
    assert_equal "/data/relationships/provider", error.pointer
  end
end

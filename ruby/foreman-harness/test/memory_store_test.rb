# frozen_string_literal: true

require_relative "test_helper"

class MemoryStoreTest < Minitest::Test
  def test_the_store_keeps_copies
    store = Foreman::Harness::MemoryStore.new
    record = { "type" => "tool", "id" => "t1", "attributes" => { "name" => "a" }, "relationships" => {} }
    store.put(record)
    record["attributes"]["name"] = "changed"
    assert_equal "a", store.get("tool", "t1")["attributes"]["name"]
    store.get("tool", "t1")["attributes"]["name"] = "changed"
    assert_equal(["a"], store.list("tool").map { |r| r["attributes"]["name"] })
    assert_nil store.get("rule", "t1")
    assert store.delete("tool", "t1")
    refute store.delete("tool", "t1")
    assert_equal [], store.list("tool")
  end

  def test_query_filters_and_gives_pages
    store = Foreman::Harness::MemoryStore.new
    %w[a b c].each do |id|
      store.put({ "type" => "turn", "id" => id, "attributes" => {},
                  "relationships" => { "session" => { "data" => { "type" => "session", "id" => id == "b" ? "s2" : "s1" } } } })
    end
    records, cursor = store.query("turn", filter: { "session" => "s1" }, limit: 1)
    assert_equal [%w[a], "a"], [records.map { |r| r["id"] }, cursor]
    records, cursor = store.query("turn", filter: { "session" => "s1" }, after: "a", limit: 1)
    assert_equal [%w[c], nil], [records.map { |r| r["id"] }, cursor]
    assert_equal(%w[a b c], store.query("turn")[0].map { |r| r["id"] })
  end
end

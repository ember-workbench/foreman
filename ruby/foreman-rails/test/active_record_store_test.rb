# frozen_string_literal: true

require_relative "test_helper"

class ActiveRecordStoreTest < Minitest::Test
  include ForemanTest

  def setup
    reset_foreman
    @store = Foreman::Rails::ActiveRecordStore.new
  end

  def record(id, name)
    { "type" => "tool", "id" => id, "attributes" => { "name" => name, "inputSchema" => { "type" => "object" } },
      "relationships" => { "x" => { "data" => nil } } }
  end

  def test_the_store_keeps_the_records_in_the_table
    @store.put(record("t1", "a"))
    @store.put(record("t2", "b"))
    assert_equal 2, Foreman::Rails::Record.where(resource_type: "tool").count
    assert_equal record("t1", "a"), @store.get("tool", "t1")
    assert_equal(%w[t1 t2], @store.list("tool").map { |r| r["id"] })
    assert_nil @store.get("rule", "t1")
  end

  def test_put_changes_a_record_that_exists
    @store.put(record("t1", "a"))
    @store.put(record("t1", "b"))
    assert_equal 1, Foreman::Rails::Record.count
    assert_equal "b", @store.get("tool", "t1")["attributes"]["name"]
  end

  def test_delete
    @store.put(record("t1", "a"))
    assert @store.delete("tool", "t1")
    refute @store.delete("tool", "t1")
    assert_equal [], @store.list("tool")
  end

  def test_the_same_id_can_be_in_two_types
    @store.put(record("x", "a"))
    @store.put(record("x", "b").merge("type" => "rule"))
    assert_equal 2, Foreman::Rails::Record.count
  end

  def turn(id, session)
    { "type" => "turn", "id" => id, "attributes" => {},
      "relationships" => { "session" => { "data" => { "type" => "session", "id" => session } } } }
  end

  def test_query_filters_by_relationship_in_sql_and_gives_pages
    %w[a b c d].each { |id| @store.put(turn(id, "s1")) }
    @store.put(turn("e", "s2"))
    assert_equal 5, Foreman::Rails::Link.where(resource_type: "turn", name: "session").count
    records, cursor = @store.query("turn", filter: { "session" => "s1" }, limit: 3)
    assert_equal [%w[a b c], "c"], [records.map { |r| r["id"] }, cursor]
    records, cursor = @store.query("turn", filter: { "session" => "s1" }, after: "c", limit: 3)
    assert_equal [%w[d], nil], [records.map { |r| r["id"] }, cursor]
    assert_equal(%w[e], @store.query("turn", filter: { "session" => "s2" })[0].map { |r| r["id"] })
    @store.put(turn("a", "s2"))
    assert_equal(%w[b c d], @store.query("turn", filter: { "session" => "s1" })[0].map { |r| r["id"] })
    @store.delete("turn", "e")
    assert_equal(%w[a], @store.query("turn", filter: { "session" => "s2" })[0].map { |r| r["id"] })
    assert_equal [[], nil], @store.query("turn", filter: { "session" => "s1", "parent" => "x" })
  end
end

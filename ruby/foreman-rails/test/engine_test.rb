# frozen_string_literal: true

require_relative "test_helper"

# The engine in a Rails app: the routes, the ActiveRecord store and the policy hook.
class EngineTest < Minitest::Test
  include ForemanTest

  class ToolPolicy < Foreman::Rails::Policy
    def create? = principal["id"] == "conformance"
  end

  def setup = reset_foreman { |config| config.policy = ToolPolicy }

  def test_version_needs_no_token
    status, _, json = request("GET", "/foreman/version", token: nil)
    assert_equal [200, { "versions" => [1] }], [status, json]
  end

  def test_a_session_is_a_row_of_the_table
    status, headers, json = create("session", { "mode" => "strict", "title" => "Plan" })
    assert_equal 201, status
    id = json["data"]["id"]
    assert_equal "/foreman/sessions/#{id}", headers["location"]
    row = Foreman::Rails::Record.find_by!(resource_type: "session", resource_id: id)
    assert_equal "Plan", JSON.parse(row.payload)["attributes"]["title"]
    assert_equal "idle", request("GET", "/foreman/sessions/#{id}")[2]["data"]["attributes"]["state"]
  end

  def test_the_policy_hook_refuses_with_403
    status, _, json = create("tool", { "name" => "echo" }, token: "other")
    assert_equal [403, "forbidden"], [status, json["errors"][0]["code"]]
    assert_equal 201, create("tool", { "name" => "echo" })[0]
  end

  def test_a_request_with_no_token_gets_401
    assert_equal 401, request("GET", "/foreman/sessions", token: nil)[0]
  end

  def test_the_resources_and_the_api_of_the_engine
    assert_kind_of Foreman::Harness::Resources, Foreman::Rails.resources
    assert_kind_of Foreman::Rails::ActiveRecordStore, Foreman::Rails.resources.store
    assert_kind_of Foreman::Harness::Api, Foreman::Rails.api
  end

  def test_the_tracer_of_the_configuration_gets_a_span_for_each_request
    spans = []
    tracer = Object.new
    tracer.define_singleton_method(:in_span) do |name, kind:, **_attributes, &block|
      spans << [name, kind]
      block.call(Foreman::Harness::Telemetry::NoSpan.new)
    end
    reset_foreman { |config| config.tracer = tracer }
    request("GET", "/foreman/sessions")
    assert_equal [["GET /foreman/sessions", :server]], spans
  end

  def test_configure_needs_authenticate
    Foreman::Rails.reset!
    error = assert_raises(RuntimeError) { Foreman::Rails.api }
    assert_match(/authenticate/, error.message)
  end
end

class EngineMigrationTest < Minitest::Test
  def test_the_app_gets_the_migration_of_the_engine
    assert_includes Rails.application.config.paths["db/migrate"].to_a, File.expand_path("../db/migrate", __dir__)
  end
end

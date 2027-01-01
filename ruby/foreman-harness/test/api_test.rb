# frozen_string_literal: true

require_relative "test_helper"
require "rack/mock"
require "tmpdir"

class ApiTest < Minitest::Test
  H = Foreman::Harness
  MEDIA = "application/vnd.api+json"

  def setup
    @authorized = []
    @errors = []
    @refuse = nil
    @resources = H::Resources.new
    principals = { "conformance" => { "id" => "u1" }, "other" => { "id" => "u2" } }
    @api = H::Api.new(
      resources: @resources,
      authenticate: ->(token) { principals[token] },
      authorize: lambda do |principal, action, resource|
        @authorized << [principal["id"], action, resource]
        @refuse != [action, resource["type"]]
      end,
      rate_limiter: H::RateLimiter.new(per_user: { capacity: 1000, refill_per_second: 1 }),
      on_error: ->(error) { @errors << error }
    )
    @app = Rack::URLMap.new("/foreman" => @api)
  end

  def request(method, path, body: nil, token: "conformance", headers: {})
    env = { "HTTP_ACCEPT" => MEDIA }
    env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
    env["CONTENT_TYPE"] = MEDIA unless body.nil?
    headers.each { |name, value| env[name] = value }
    env[:input] = body.is_a?(String) ? body : JSON.generate(body) unless body.nil?
    response = Rack::MockRequest.new(@app).request(method, path, env)
    json = response.body.empty? ? nil : JSON.parse(response.body)
    [response.status, response.headers, json]
  end

  def create(type, attributes, relationships: nil, token: "conformance")
    data = { "type" => type, "attributes" => attributes }
    data["relationships"] = relationships if relationships
    request("POST", "/foreman/#{H::Resources.plural(type)}", body: { "data" => data }, token: token)
  end

  def error_of(json) = json["errors"][0].slice("status", "code")
  def ref(type, id) = { "data" => { "type" => type, "id" => id } }

  def test_version_needs_no_token
    status, headers, json = request("GET", "/foreman/version", token: nil)
    assert_equal 200, status
    assert_match %r{\Aapplication/json}, headers["content-type"]
    assert_equal({ "versions" => [1] }, json)
  end

  def test_the_version_header
    status, headers, json = request("GET", "/foreman/sessions", headers: { "HTTP_FOREMAN_VERSION" => "2, 1" })
    assert_equal 200, status
    assert_equal "1", headers["foreman-version"]
    assert_equal [], json["data"]
    status, _, json = request("GET", "/foreman/sessions", headers: { "HTTP_FOREMAN_VERSION" => "99" })
    assert_equal [400, { "status" => "400", "code" => "unsupported-version" }], [status, error_of(json)]
    status, _, json = request("GET", "/foreman/sessions", headers: { "HTTP_FOREMAN_VERSION" => "x" })
    assert_equal [400, { "status" => "400", "code" => "bad-request" }], [status, error_of(json)]
    assert_equal({ "header" => "Foreman-Version" }, json["errors"][0]["source"])
  end

  def test_a_request_needs_a_token_that_the_server_accepts
    status, headers, json = request("GET", "/foreman/tools", token: nil)
    assert_equal [401, { "status" => "401", "code" => "unauthenticated" }], [status, error_of(json)]
    assert_equal "Bearer", headers["www-authenticate"]
    assert_match %r{\Aapplication/vnd\.api\+json}, headers["content-type"]
    status, = request("GET", "/foreman/tools", token: "bad")
    assert_equal 401, status
  end

  def test_the_rate_limit
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u" } },
                     rate_limiter: H::RateLimiter.new(per_user: { capacity: 0, refill_per_second: 0.5 }))
    response = Rack::MockRequest.new(Rack::URLMap.new("/foreman" => api))
                                .get("/foreman/sessions", "HTTP_AUTHORIZATION" => "Bearer x")
    assert_equal 429, response.status
    assert_equal "2", response.headers["retry-after"]
    assert_equal "rate-limited", JSON.parse(response.body)["errors"][0]["code"]
  end

  def test_a_body_must_be_json_api
    status, _, json = request("POST", "/foreman/sessions", body: { "data" => {} },
                                                           headers: { "CONTENT_TYPE" => "application/json" })
    assert_equal [415, { "status" => "415", "code" => "unsupported-media-type" }], [status, error_of(json)]
    status, _, json = request("POST", "/foreman/sessions", body: "{not json")
    assert_equal [400, { "status" => "400", "code" => "bad-request" }], [status, error_of(json)]
  end

  def test_a_path_with_no_route_gets_404
    status, _, json = request("GET", "/foreman/robots")
    assert_equal [404, { "status" => "404", "code" => "not-found" }], [status, error_of(json)]
    assert_equal 404, request("PUT", "/foreman/sessions/x")[0]
    assert_equal 404, request("GET", "/foreman/sessions/a/b")[0]
  end

  def test_the_resource_operations
    status, headers, json = create("tool", { "name" => "echo", "approval" => "auto" })
    assert_equal 201, status
    id = json["data"]["id"]
    assert_equal "/foreman/tools/#{id}", headers["location"]
    assert_equal({ "self" => "/foreman/tools/#{id}" }, json["data"]["links"])
    assert_equal "echo", request("GET", "/foreman/tools/#{id}")[2]["data"]["attributes"]["name"]
    assert_equal([id], request("GET", "/foreman/tools")[2]["data"].map { |r| r["id"] })
    status, _, json = request("PATCH", "/foreman/tools/#{id}",
                              body: { "data" => { "type" => "tool", "id" => id, "attributes" => { "approval" => "ask" } } })
    assert_equal [200, "ask"], [status, json["data"]["attributes"]["approval"]]
    assert_equal [204, nil], request("DELETE", "/foreman/tools/#{id}").values_at(0, 2)
    status, _, json = request("DELETE", "/foreman/tools/#{id}")
    assert_equal [404, "not-found"], [status, json["errors"][0]["code"]]
  end

  def test_the_errors_of_the_resource_service
    status, _, json = create("session", { "mode" => "chaos" })
    assert_equal [422, "/data/attributes/mode"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = create("session", { "mode" => "strict", "state" => "closed" })
    assert_equal [422, "/data/attributes/state"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = request("GET", "/foreman/sessions/conformance-missing")
    assert_equal [404, "not-found"], [status, json["errors"][0]["code"]]
  end

  def test_the_authorize_hook
    create("tool", { "name" => "echo" })
    @refuse = %w[list tool]
    status, _, json = request("GET", "/foreman/tools")
    assert_equal [403, { "status" => "403", "code" => "forbidden" }], [status, error_of(json)]
    assert_equal ["u1", "list", { "type" => "tool" }], @authorized.last
    request("GET", "/foreman/sessions/s9")
    assert_equal ["u1", "read", { "type" => "session", "id" => "s9" }], @authorized.last
  end

  def test_a_list_gives_pages_with_a_link_to_the_next_page
    3.times { |index| create("tool", { "name" => "t#{index}" }) }
    status, _, json = request("GET", "/foreman/tools?page%5Bsize%5D=2")
    assert_equal [200, %w[t0 t1]], [status, json["data"].map { |r| r["attributes"]["name"] }]
    after = json["data"][1]["id"]
    assert_equal "/foreman/tools?page%5Bsize%5D=2&page%5Bafter%5D=#{after}", json["links"]["next"]
    json = request("GET", json["links"]["next"])[2]
    assert_equal [%w[t2], nil], [json["data"].map { |r| r["attributes"]["name"] }, json.dig("links", "next")]
    assert_equal 3, request("GET", "/foreman/tools")[2]["data"].length
    status, _, json = request("GET", "/foreman/tools?page%5Bsize%5D=0")
    assert_equal [400, "page[size]"], [status, json["errors"][0]["source"]["parameter"]]
  end

  def test_a_list_takes_a_filter_of_relationships
    s1 = create("session", { "mode" => "strict" })[2]["data"]["id"]
    s2 = create("session", { "mode" => "strict" })[2]["data"]["id"]
    t1 = create("turn", { "author" => "user", "authorId" => "u1" }, relationships: { "session" => ref("session", s1) })
    create("turn", { "author" => "user", "authorId" => "u1" }, relationships: { "session" => ref("session", s2) })
    json = request("GET", "/foreman/turns?filter%5Bsession%5D=#{s1}")[2]
    assert_equal([t1[2]["data"]["id"]], json["data"].map { |r| r["id"] })
  end

  def test_a_user_turn_is_done_at_once_and_belongs_to_the_user
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    status, _, json = create("turn", { "author" => "user", "authorId" => "u1" })
    assert_equal [422, "/data/relationships/session"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = create("turn", { "author" => "user", "authorId" => "u2" },
                             relationships: { "session" => ref("session", session) })
    assert_equal [422, "/data/attributes/authorId"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = create("turn", { "author" => "user", "authorId" => "u1" },
                             relationships: { "session" => ref("session", session) })
    assert_equal [201, "done"], [status, json["data"]["attributes"]["state"]]
    turn = json["data"]["id"]
    status, _, json = request("PATCH", "/foreman/turns/#{turn}", body: { "data" => { "type" => "turn" } })
    assert_equal [422, "/data/attributes"], [status, json["errors"][0]["source"]["pointer"]]
  end

  def test_an_agent_turn_needs_an_agent_and_fails_with_no_runner
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    status, _, json = create("turn", { "author" => "agent", "authorId" => "nope" },
                             relationships: { "session" => ref("session", session) })
    assert_equal [422, "/data/attributes/authorId"], [status, json["errors"][0]["source"]["pointer"]]
    agent = create("agent", { "name" => "helper", "kind" => "loop" })[2]["data"]["id"]
    status, _, json = create("turn", { "author" => "agent", "authorId" => agent },
                             relationships: { "session" => ref("session", session) })
    assert_equal [201, "error"], [status, json["data"]["attributes"]["state"]]
  end

  def test_an_agent_turn_is_refused_while_an_agent_turn_of_the_session_runs
    agent = create("agent", { "name" => "helper", "kind" => "loop" })[2]["data"]["id"]
    session = @resources.insert("session", { "attributes" => { "mode" => "strict", "state" => "agentTurn" } })
    status, _, json = create("turn", { "author" => "agent", "authorId" => agent },
                             relationships: { "session" => ref("session", session["id"]) })
    assert_equal "session-busy", json["errors"][0]["code"]
    assert_equal 409, status
  end

  def test_an_agent_turn_is_refused_when_the_budget_of_the_session_is_spent
    agent = create("agent", { "name" => "helper", "kind" => "loop" })[2]["data"]["id"]
    budget = @resources.insert("budget", { "attributes" => { "scope" => "session", "maxSteps" => 0 } })
    session = @resources.insert("session", { "attributes" => { "mode" => "strict" },
                                             "relationships" => { "budget" => ref("budget", budget["id"]) } })
    status, _, json = create("turn", { "author" => "agent", "authorId" => agent },
                             relationships: { "session" => ref("session", session["id"]) })
    assert_equal [429, "budget-exceeded"], [status, json["errors"][0]["code"]]
  end

  def test_an_agent_turn_goes_to_the_run_turn_hook
    runs = []
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } },
                     run_turn: ->(turn, session_id) { runs << [turn["id"], session_id] })
    @app = Rack::URLMap.new("/foreman" => api)
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    agent = create("agent", { "name" => "helper", "kind" => "loop" })[2]["data"]["id"]
    json = create("turn", { "author" => "agent", "authorId" => agent },
                  relationships: { "session" => ref("session", session) })[2]
    assert_equal "pending", json["data"]["attributes"]["state"]
    assert_equal [[json["data"]["id"], session]], runs
  end

  def test_a_client_adds_only_user_messages_to_its_own_user_turn
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = create("turn", { "author" => "user", "authorId" => "u1" },
                  relationships: { "session" => ref("session", session) })[2]["data"]["id"]
    parts = [{ "type" => "text", "text" => "Hello" }]
    status, _, json = create("message", { "role" => "user", "parts" => parts })
    assert_equal [422, "/data/relationships/turn"], [status, json["errors"][0]["source"]["pointer"]]
    status, = create("message", { "role" => "user", "parts" => parts },
                     relationships: { "turn" => ref("turn", turn) }, token: "other")
    assert_equal 422, status
    status, _, json = create("message", { "role" => "assistant", "parts" => parts },
                             relationships: { "turn" => ref("turn", turn) })
    assert_equal [422, "/data/attributes/role"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = create("message", { "role" => "user", "parts" => parts }, relationships: { "turn" => ref("turn", turn) })
    assert_equal 201, status
    status, = request("PATCH", "/foreman/messages/#{json['data']['id']}", body: { "data" => { "type" => "message" } })
    assert_equal 422, status
  end

  def test_only_the_server_makes_tool_calls_and_approvals
    status, _, json = create("tool-call", { "name" => "echo" })
    assert_equal [422, "/data/type"], [status, json["errors"][0]["source"]["pointer"]]
    # The attributes are the ones that the server gives, so only the type is wrong.
    status, _, json = create("approval", { "kind" => "approval", "prompt" => "Run it?" })
    assert_equal [422, "/data/type"], [status, json["errors"][0]["source"]["pointer"]]
  end

  def server_approval
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => "a1" },
                                       "relationships" => { "session" => ref("session", session) } })
    @resources.insert("approval", { "attributes" => { "kind" => "approval", "prompt" => "Run it?" },
                                    "relationships" => { "turn" => ref("turn", turn["id"]) } })
  end

  def test_an_approval_takes_one_answer
    answers = []
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } },
                     on_answer: ->(approval, approved) { answers << [approval["id"], approved] })
    @app = Rack::URLMap.new("/foreman" => api)
    approval = server_approval
    path = "/foreman/approvals/#{approval['id']}"
    status, _, json = request("PATCH", path,
                              body: { "data" => { "type" => "approval", "attributes" => { "answer" => "approve" } } })
    assert_equal [200, "answered", "approve"], [status, json["data"]["attributes"]["state"], json["data"]["attributes"]["answer"]]
    assert_equal [[approval["id"], true]], answers
    status, _, json = request("PATCH", path, body: { "data" => { "type" => "approval", "attributes" => { "answer" => "deny" } } })
    assert_equal [422, "/data/attributes/answer"], [status, json["errors"][0]["source"]["pointer"]]
  end

  # ADR 0109: the resume after a restart is for the built-in loop only. A run_turn hook gets
  # the answer through on_answer, and the server does not change its turn.
  def test_an_answer_does_not_end_the_turn_of_a_run_turn_hook
    answers = []
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, run_turn: ->(*) {},
                     on_answer: ->(approval, approved) { answers << [approval["id"], approved] })
    @app = Rack::URLMap.new("/foreman" => api)
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => "a1", "state" => "awaitingHuman" },
                                       "relationships" => { "session" => ref("session", session) } })
    call = @resources.insert("tool-call", { "attributes" => { "name" => "x", "state" => "awaitingApproval" },
                                            "relationships" => { "turn" => ref("turn", turn["id"]) } })
    approval = @resources.insert("approval", { "attributes" => { "kind" => "approval", "prompt" => "Run it?" },
                                               "relationships" => { "turn" => ref("turn", turn["id"]),
                                                                    "toolCall" => ref("tool-call", call["id"]) } })
    request("PATCH", "/foreman/approvals/#{approval['id']}",
            body: { "data" => { "type" => "approval", "attributes" => { "answer" => "approve" } } })
    assert_equal [[approval["id"], true]], answers
    assert_equal "awaitingApproval", @resources.find("tool-call", call["id"])["attributes"]["state"]
    assert_equal "awaitingHuman", @resources.find("turn", turn["id"])["attributes"]["state"]
  end

  def test_deleting_a_session_deletes_its_turns_and_their_resources
    approval = server_approval
    turn = approval["relationships"]["turn"]["data"]["id"]
    session = @resources.get("turn", turn)["relationships"]["session"]["data"]["id"]
    message = @resources.insert("message",
                                { "attributes" => { "role" => "assistant" }, "relationships" => { "turn" => ref("turn", turn) } })
    call = @resources.insert("tool-call",
                             { "attributes" => { "name" => "echo" }, "relationships" => { "turn" => ref("turn", turn) } })
    assert_equal 204, request("DELETE", "/foreman/sessions/#{session}")[0]
    [["turn", turn], ["message", message["id"]], ["tool-call", call["id"]], ["approval", approval["id"]],
     ["session", session]].each { |type, id| assert_nil @resources.get(type, id), type }
  end

  def test_an_unknown_error_is_500_and_goes_to_on_error
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } },
                     authorize: ->(*) { raise "boom" }, on_error: ->(error) { @errors << error })
    @app = Rack::URLMap.new("/foreman" => api)
    status, _, json = request("GET", "/foreman/tools")
    assert_equal [500, "500"], [status, json["errors"][0]["status"]]
    assert_equal ["boom"], @errors.map(&:message)
  end

  # An API with a runtime whose agent turns run the block, and a session for them.
  def run_agents(state = "idle", &work)
    provider = Object.new
    provider.define_singleton_method(:chat) do |_request, cancel|
      work&.call(cancel)
      cancel.check!
      { "parts" => [], "usage" => H::Resources::NO_USAGE }
    end
    @runtime = H::Runtime.new(resources: @resources, provider_for: ->(*) { provider })
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, runtime: @runtime,
                     on_error: ->(e) { @errors << e })
    @app = Rack::URLMap.new("/foreman" => api)
    @agent = @resources.insert("agent", { "attributes" => { "name" => "helper", "kind" => "loop" } })["id"]
    @session = @resources.insert("session", { "attributes" => { "mode" => "strict", "state" => state } })["id"]
  end

  def agent_turn
    create("turn", { "author" => "agent", "authorId" => @agent }, relationships: { "session" => ref("session", @session) })
  end

  def test_the_second_of_two_agent_turns_at_the_same_time_is_refused
    run_agents { |cancel| cancel.wait(5) }
    # The other turn starts after the check of this request.
    other = nil
    @resources.on_change do |change|
      next if other || change[:type] != "turn" || change[:op] != "create"

      other = true
      other = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => @agent },
                                          "relationships" => { "session" => ref("session", @session) } })
      @runtime.start(other, @session, [@agent])
    end
    status, _, json = agent_turn
    assert_equal [409, "session-busy"], [status, json["errors"][0]["code"]]
    assert_equal([other["id"]], @resources.list("turn").map { |turn| turn["id"] })
    @runtime.shutdown
  end

  def test_a_paused_session_takes_no_agent_turn
    run_agents("paused")
    status, _, json = agent_turn
    assert_equal [409, "conflict"], [status, json["errors"][0]["code"]]
    assert_empty @resources.list("turn")
  end

  # A store whose reads of an approval take some time.
  class SlowApprovals < H::MemoryStore
    def get(type, id) = super.tap { sleep 0.03 if type == "approval" }
  end

  def test_one_of_two_answers_at_the_same_time_passes
    @resources = H::Resources.new(store: SlowApprovals.new)
    answers = Queue.new
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } },
                     on_answer: ->(_, approved) { answers << approved })
    @app = Rack::URLMap.new("/foreman" => api)
    path = "/foreman/approvals/#{server_approval['id']}"
    statuses = %w[approve deny].map do |answer|
      body = { "data" => { "type" => "approval", "attributes" => { "answer" => answer } } }
      Thread.new { request("PATCH", path, body: body)[0] }
    end.map(&:value)
    assert_equal [200, 422], statuses.sort
    assert_equal 1, answers.size
  end

  def test_the_run_gets_an_answer_when_the_hook_fails
    resumed = []
    runtime = H::Runtime.new(resources: @resources)
    runtime.define_singleton_method(:resume) { |approval, approved| resumed << [approval["id"], approved] }
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, runtime: runtime,
                     on_answer: ->(*) { raise "No mail." }, on_error: ->(error) { @errors << error })
    @app = Rack::URLMap.new("/foreman" => api)
    approval = server_approval
    status, = request("PATCH", "/foreman/approvals/#{approval['id']}",
                      body: { "data" => { "type" => "approval", "attributes" => { "answer" => "approve" } } })
    assert_equal [200, [[approval["id"], true]], ["No mail."]], [status, resumed, @errors.map(&:message)]
  end

  def test_the_mode_changes_only_when_the_session_is_idle
    busy, idle = %w[agentTurn idle].map do |state|
      @resources.insert("session", { "attributes" => { "mode" => "strict", "state" => state } })["id"]
    end
    patch = lambda do |id, attributes|
      request("PATCH", "/foreman/sessions/#{id}", body: { "data" => { "type" => "session", "attributes" => attributes } })
    end
    status, _, json = patch.call(busy, { "mode" => "handoff" })
    assert_equal [422, "/data/attributes/mode"], [status, json["errors"][0]["source"]["pointer"]]
    assert_equal "The mode can change only when the session is idle.", json["errors"][0]["detail"]
    assert_equal 200, patch.call(busy, { "mode" => "strict", "title" => "T" })[0]
    assert_equal "handoff", patch.call(idle, { "mode" => "handoff" })[2]["data"]["attributes"]["mode"]
    assert_equal 404, patch.call("missing", { "title" => "T" })[0]
  end

  def test_the_delete_of_a_session_stops_its_run
    started = Queue.new
    ended = Queue.new
    run_agents do |cancel|
      started << true
      ended << cancel.wait(5)
    end
    agent_turn
    started.pop
    assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
    assert_equal true, ended.pop
    @runtime.wait
    %w[session turn message].each { |type| assert_empty @resources.list(type), type }
    assert_empty @errors
  end

  def test_the_delete_of_a_session_leaves_no_text_of_its_run
    started = Queue.new
    provider = Object.new
    provider.define_singleton_method(:chat) do |_request, cancel, &on_text|
      on_text.call("Half")
      started << true
      cancel.wait(5)
      cancel.check!
    end
    run_agents
    @runtime.instance_variable_set(:@provider_for, ->(*) { provider })
    agent_turn
    started.pop
    list = @resources.method(:list)
    @resources.define_singleton_method(:list) do |type, filter = nil|
      # The run can keep its text after the list of the messages.
      list.call(type, filter).tap { sleep 0.1 if type == "message" }
    end
    assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
    @runtime.wait
    assert_empty list.call("message")
    assert_empty @errors
  end

  def insert_turn(author: "user", state: "done", relationships: {})
    @resources.insert("turn", { "attributes" => { "author" => author, "authorId" => "u1", "state" => state },
                                "relationships" => { "session" => ref("session", @session) }.merge(relationships) })
  end

  def insert_message(turn_id)
    @resources.insert("message", { "attributes" => { "role" => "user", "parts" => [{ "type" => "text", "text" => "Hi" }] },
                                   "relationships" => { "turn" => ref("turn", turn_id) } })
  end

  # The number of records of each type that a deleted session must not leave.
  def left
    sizes = %w[session turn message tool-call approval attachment].to_h { |type| [type, @resources.list(type).size] }
    sizes.select { |_, size| size.positive? }
  end

  def test_the_delete_of_a_session_removes_the_turns_that_its_run_makes_during_the_delete
    [1, 2, 3].product([0, 2]).each do |count, earlier|
      @resources = H::Resources.new
      started = Queue.new
      go = Queue.new
      run_agents do
        started << true
        go.pop
      end
      earlier.times { insert_turn }
      agents = { "data" => [{ "type" => "agent", "id" => @agent }] * count }
      create("turn", { "author" => "agent", "authorId" => @agent },
             relationships: { "session" => ref("session", @session), "agents" => agents })
      started.pop
      list = @resources.method(:list)
      runtime = @runtime
      @resources.define_singleton_method(:list) do |type, filter = {}|
        list.call(type, filter).tap do
          next if type != "turn" || go.closed?

          go.close # The run makes the turns of its next agents now.
          runtime.wait
        end
      end
      assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
      assert_equal({}, left, "#{count} agents, #{earlier} earlier turns")
      assert_empty @errors
    end
  end

  def test_the_delete_of_a_session_removes_what_a_request_adds_during_the_delete
    run_agents
    insert_message(insert_turn["id"])
    delete = @resources.method(:delete)
    test = self
    session = ref("session", @session)
    @resources.define_singleton_method(:delete) do |type, id|
      if type == "session"
        test.insert_message(test.insert_turn["id"])
        insert("attachment", { "attributes" => { "name" => "a.txt", "mediaType" => "text/plain" },
                               "relationships" => { "session" => session } })
      end
      delete.call(type, id)
    end
    assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
    assert_equal({}, left)
  end

  def test_the_delete_of_a_session_goes_on_when_a_turn_is_gone_already
    run_agents
    turns = [insert_turn, insert_turn(author: "agent", state: "pending")].map { |turn| turn["id"] }
    resources = @resources
    list = resources.method(:list)
    resources.define_singleton_method(:list) do |type, filter = {}|
      # Another request deletes the turns after this list.
      list.call(type, filter).tap { turns.shift(2).each { |id| resources.delete("turn", id) } if type == "turn" }
    end
    assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
    assert_equal({}, left)
    assert_empty @errors
  end

  def test_the_delete_of_a_session_tells_the_clients_of_each_record
    run_agents
    insert_message(insert_turn["id"])
    rooms = []
    @resources.on_change do |change|
      # The bridge finds the room of a message through its turn.
      turn = change[:record].dig("relationships", "turn", "data", "id")
      rooms << [change[:type], turn.nil? || !@resources.get("turn", turn).nil?] if change[:op] == "delete"
    end
    assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
    assert_equal [["message", true], ["turn", true], ["session", true]], rooms
  end

  def test_the_delete_of_an_unknown_attachment_does_not_call_the_content_store
    contents = H::MemoryContents.new
    deleted = []
    contents.define_singleton_method(:delete) { |id| deleted << id }
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, contents: contents)
    @app = Rack::URLMap.new("/foreman" => api)
    assert_equal 404, request("DELETE", "/foreman/attachments/none")[0]
    assert_empty deleted
  end

  # An API with a content store, and an attachment in a session.
  def attachment_in(contents)
    run_agents
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, contents: contents,
                     on_error: ->(e) { @errors << e })
    @app = Rack::URLMap.new("/foreman" => api)
    @resources.insert("attachment", { "attributes" => { "name" => "a.txt", "mediaType" => "text/plain" },
                                      "relationships" => { "session" => ref("session", @session) } })["id"]
  end

  def upload(id, bytes = "secret") = request("POST", "/foreman/attachments/#{id}/content", body: bytes)[0]

  def test_an_upload_that_runs_during_the_delete_leaves_no_bytes
    moments = ["before the bytes", "after the bytes", "before a failure"]
    left = %w[attachments sessions].product(moments).reject do |target, moment|
      @resources = H::Resources.new
      contents = H::MemoryContents.new
      id = attachment_in(contents)
      started = Queue.new
      go = Queue.new
      put = contents.method(:put)
      contents.define_singleton_method(:put) do |*args|
        put.call(*args) if moment == "after the bytes"
        started << true
        go.pop
        put.call(*args) unless moment == "after the bytes"
        raise "The disk is slow." if moment == "before a failure"
      end
      status = Thread.new { upload(id) }
      started.pop
      assert_equal 204, request("DELETE", "/foreman/#{target}/#{target == 'sessions' ? @session : id}")[0]
      go << true
      assert_equal moment == "before a failure" ? 500 : 404, status.value, moment
      contents.get(id).nil?
    end
    assert_empty left
  end

  def test_an_upload_between_the_two_deletes_of_an_attachment_leaves_no_bytes
    contents = H::MemoryContents.new
    id = attachment_in(contents)
    delete = @resources.method(:delete)
    test = self
    @resources.define_singleton_method(:delete) do |type, record_id|
      test.assert_equal 200, test.upload(id)
      delete.call(type, record_id)
    end
    assert_equal 204, request("DELETE", "/foreman/attachments/#{id}")[0]
    assert_nil contents.get(id)
  end

  # A plain content store on disk. Its `delete` raises for an id that has no bytes.
  class FileContents
    def initialize(folder) = @folder = folder
    def path(id) = File.join(@folder, id)
    def get(id) = File.exist?(path(id)) ? File.binread(path(id)) : nil
    def put(id, bytes) = File.binwrite(path(id), bytes)
    def delete(id) = File.delete(path(id))
  end

  def with_file_contents
    Dir.mktmpdir do |folder|
      @resources = H::Resources.new
      contents = FileContents.new(folder)
      yield contents, attachment_in(contents)
      assert_empty @resources.list("attachment")
      assert_empty Dir.children(folder)
    end
  end

  def test_a_content_store_that_raises_for_a_missing_id_deletes_a_file
    with_file_contents do |_, id|
      assert_equal [200, 204], [upload(id), request("DELETE", "/foreman/attachments/#{id}")[0]]
    end
  end

  def test_a_content_store_that_raises_for_a_missing_id_deletes_a_file_with_no_bytes
    with_file_contents { |_, id| assert_equal 204, request("DELETE", "/foreman/attachments/#{id}")[0] }
  end

  def test_a_content_store_that_raises_for_a_missing_id_deletes_a_session_with_files
    with_file_contents do |_, id|
      others = Array.new(3) do
        copy = @resources.get("attachment", id).slice("attributes", "relationships")
        @resources.insert("attachment", copy)["id"]
      end
      others.each { |other| assert_equal 200, upload(other) }
      assert_equal 204, request("DELETE", "/foreman/sessions/#{@session}")[0]
      assert_nil @resources.get("session", @session)
    end
  end

  def test_a_content_store_that_raises_for_a_missing_id_keeps_the_error_of_the_upload
    with_file_contents do |contents, id|
      test = self
      contents.define_singleton_method(:put) do |*|
        test.assert_equal 204, test.request("DELETE", "/foreman/attachments/#{id}")[0]
        raise "The disk is full."
      end
      assert_equal 500, upload(id)
      assert_equal ["The disk is full."], @errors.map(&:message)
    end
  end

  def test_a_delete_can_go_again_after_the_content_store_failed
    contents = H::MemoryContents.new
    id = attachment_in(contents)
    assert_equal 200, upload(id)
    delete = contents.method(:delete)
    failures = ["The disk is gone."]
    contents.define_singleton_method(:delete) { |key| failures.empty? ? delete.call(key) : raise(failures.pop) }
    assert_equal [500, 204], Array.new(2) { request("DELETE", "/foreman/attachments/#{id}")[0] }
    assert_nil contents.get(id)
  end

  def test_an_upload_that_fails_keeps_the_bytes_of_an_attachment_that_is_there
    contents = H::MemoryContents.new
    id = attachment_in(contents)
    assert_equal [200, 409], [upload(id), upload(id, "new")]
    assert_equal "secret", contents.get(id)
    assert_equal 404, upload("none")
    assert_nil contents.get("none")
  end

  def test_the_delete_of_an_attachment_removes_its_bytes
    contents = H::MemoryContents.new
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, contents: contents)
    @app = Rack::URLMap.new("/foreman" => api)
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    ids = %w[a.txt b.txt].map do |name|
      attachment = @resources.insert("attachment", { "attributes" => { "name" => name, "mediaType" => "text/plain" },
                                                     "relationships" => { "session" => ref("session", session) } })
      contents.put(attachment["id"], "bytes")
      attachment["id"]
    end
    assert_equal 204, request("DELETE", "/foreman/attachments/#{ids[0]}")[0]
    assert_equal([nil, "bytes"], ids.map { |id| contents.get(id) })
    assert_equal 404, request("DELETE", "/foreman/attachments/#{ids[0]}")[0]
    request("DELETE", "/foreman/sessions/#{session}")
    assert_nil contents.get(ids[1])
    assert_empty @resources.list("attachment")
  end

  def test_a_body_that_is_not_utf8_does_not_go_into_the_store
    %w[POST PATCH].each do |method|
      status, _, json = request(method, method == "POST" ? "/foreman/rules" : "/foreman/rules/x",
                                body: %({"data":{"type":"rule","attributes":{"name":"caf\xE9"}}}))
      assert_equal [400, "bad-request"], [status, json["errors"][0]["code"]]
    end
    assert_equal([200, []], request("GET", "/foreman/rules").values_at(0, 2).then { |code, json| [code, json["data"]] })
    status, _, json = request("POST", "/foreman/rules", body: %({"data":{"type":"rule","attributes":{"name":"caf\u00e9"}}}).b)
    assert_equal [201, "caf\u00e9"], [status, json["data"]["attributes"]["name"]]
  end

  def test_escapes_that_are_not_valid
    headers = { "HTTP_AUTHORIZATION" => "Bearer conformance" }
    { "page[size]=%ff" => 400, "filter[session]=%ff" => 400, "%ff=1" => 400, "a=%zz" => 400, "a=%" => 400, "a" => 200,
      "page[size]=1&page[size]=2" => 200 }.each do |query, expected|
      status, _, body = @api.call(headers.merge("REQUEST_METHOD" => "GET", "PATH_INFO" => "/turns", "QUERY_STRING" => query))
      assert_equal expected, status, query
      assert_equal "The query is not valid.", JSON.parse(body.join)["errors"][0]["detail"] if status == 400
    end
    %w[/rules/%ff /rules/%ff/x /turns/%ff/stop].each { |path| assert_equal 404, request("GET", "/foreman#{path}")[0] }
    assert_empty @errors
  end

  # An API with a bridge that keeps its events, and a content store.
  def api_with_events(**)
    events = []
    bridge = Object.new
    bridge.define_singleton_method(:emit) { |session, body| events << [session, body] }
    api = H::Api.new(resources: @resources, authenticate: ->(_) { { "id" => "u1" } }, bridge: bridge,
                     authorize: ->(_, action, resource) { @refuse != [action, resource["type"]] }, **)
    @app = Rack::URLMap.new("/foreman" => api)
    events
  end

  def test_whoami_gives_the_principal
    assert_equal([200, { "type" => "principal", "id" => "u1" }],
                 request("GET", "/foreman/whoami").then { |code, _, json| [code, json["data"]] })
    assert_equal 404, request("POST", "/foreman/whoami", body: {})[0]
  end

  def test_the_routes_that_do_not_exist
    [%w[GET /robots/a/b], %w[GET /turns/a/stop], %w[DELETE /attachments/a/content], %w[POST /turns/a/session],
     %w[GET /turns/a/b/c],
     %w[GET /turns//session], %w[GET /turns/], %w[GET /], %w[DELETE /turns], %w[GET /robots/a]].each do |method, path|
      status, _, json = request(method, "/foreman#{path}", headers: { "CONTENT_TYPE" => MEDIA })
      assert_equal [404, "No route for #{method} /foreman#{path}."], [status, json["errors"][0]["detail"]]
    end
  end

  def test_each_route_asks_the_authorize_hook
    api_with_events
    [%w[GET /tools list tool], %w[POST /tools create tool], %w[GET /tools/a read tool], %w[PATCH /tools/a update tool],
     %w[DELETE /tools/a delete tool], %w[POST /turns/a/stop update turn], %w[POST /attachments/a/content update attachment],
     %w[GET /attachments/a/content read attachment], %w[GET /turns/a/session read turn]].each do |method, path, action, type|
      @refuse = [action, type]
      body = %w[POST PATCH].include?(method) ? { "data" => { "type" => type } } : nil
      assert_equal 403, request(method, "/foreman#{path}", body: body)[0], "#{method} #{path}"
      @refuse = nil
      refute_equal 403, request(method, "/foreman#{path}", body: body)[0], "#{method} #{path}"
    end
  end

  def test_the_stop_route_stops_a_turn
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => "a1" },
                                       "relationships" => { "session" => ref("session", session) } })
    status, _, json = request("POST", "/foreman/turns/#{turn['id']}/stop")
    assert_equal [200, "cancelled"], [status, json["data"]["attributes"]["state"]]
  end

  def test_a_path_below_the_stop_route_is_no_route
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => "a1" },
                                       "relationships" => { "session" => ref("session", session) } })
    status, _, json = request("POST", "/foreman/turns/#{turn['id']}/stop/now", body: {})
    assert_equal [404, "No route for POST /foreman/turns/#{turn['id']}/stop/now."],
                 [status, json["errors"][0]["detail"]]
    assert_equal "pending", @resources.get("turn", turn["id"])["attributes"]["state"]
  end

  def attachment
    session = @resources.insert("session", { "attributes" => { "mode" => "strict" } })
    @resources.insert("attachment", { "attributes" => { "name" => "a.txt", "mediaType" => "text/plain" },
                                      "relationships" => { "session" => ref("session", session["id"]) } })["id"]
  end

  def test_an_attachment_takes_its_content_one_time
    api_with_events(max_upload_bytes: 4)
    path = "/foreman/attachments/#{attachment}/content"
    upload = ->(bytes) { request("POST", path, body: bytes, headers: { "CONTENT_TYPE" => "text/plain" }) }
    assert_equal([404, "not-found"], request("GET", path).then { |code, _, json| [code, json["errors"][0]["code"]] })
    status, _, json = upload.call("12345")
    assert_equal [422, "The file is larger than 4 bytes."], [status, json["errors"][0]["detail"]]
    status, _, json = upload.call("1234")
    assert_equal [200, 4, path], [status, *json["data"]["attributes"].values_at("size", "url")]
    assert_equal([409, "conflict"], upload.call("12").then { |code, _, other| [code, other["errors"][0]["code"]] })
    response = Rack::MockRequest.new(@app).get(path, "HTTP_AUTHORIZATION" => "Bearer x")
    assert_equal [200, "text/plain", "1234"], [response.status, response["content-type"], response.body]
  end

  def test_the_related_resources_of_a_relationship
    session = @resources.insert("session", { "attributes" => { "mode" => "strict" } })["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "user", "authorId" => "u1" },
                                       "relationships" => { "session" => ref("session", session) } })["id"]
    message = @resources.insert("message", { "attributes" => { "role" => "user" },
                                             "relationships" => { "turn" => ref("turn", turn) } })["id"]
    tools = %w[one two].map { |name| @resources.insert("tool", { "attributes" => { "name" => name } })["id"] }
    agent = @resources.insert("agent", { "attributes" => { "name" => "a", "kind" => "loop" }, "relationships" => {
                                "tools" => { "data" => tools.map { |id| { "type" => "tool", "id" => id } } }
                              } })["id"]
    ids = lambda do |path|
      data = request("GET", "/foreman#{path}")[2]["data"]
      data.is_a?(Array) ? data.map { |r| r["id"] } : data && data["id"]
    end
    assert_equal session, ids.call("/turns/#{turn}/session")
    assert_equal [message], ids.call("/turns/#{turn}/messages")
    assert_equal tools, ids.call("/agents/#{agent}/tools")
    assert_equal [], ids.call("/agents/#{agent}/skills")
    assert_nil ids.call("/agents/#{agent}/provider")
    @refuse = %w[read tool]
    assert_equal 403, request("GET", "/foreman/agents/#{agent}/tools")[0]
    assert_equal 404, request("GET", "/foreman/agents/#{agent}/robots")[0]
    json = request("GET", "/foreman/sessions/#{session}")[2]
    refute json["data"]["relationships"]&.key?("turns")
  end

  def test_the_body_of_a_change
    id = create("tool", { "name" => "echo" })[2]["data"]["id"]
    assert_equal 400, request("PATCH", "/foreman/tools/#{id}", body: "{")[0]
    status, _, json = request("PATCH", "/foreman/tool-calls/x", body: { "data" => {} })
    assert_equal [422, "Only the server makes a tool-call."], [status, json["errors"][0]["detail"]]
    approval = server_approval["id"]
    status, _, json = request("PATCH", "/foreman/approvals/#{approval}",
                              body: { "data" => { "type" => "approval", "id" => "other" } })
    assert_equal [409, "/data/id"], [status, json["errors"][0]["source"]["pointer"]]
    status, _, json = create("message", nil, relationships: { "turn" => ref("turn", "none") })
    assert_equal [422, "/data/relationships/turn"], [status, json["errors"][0]["source"]["pointer"]]
    assert_equal 404, request("DELETE", "/foreman/sessions/none")[0]
  end

  def test_an_answer_goes_to_the_room_of_the_session
    events = api_with_events
    session = create("session", { "mode" => "strict" })[2]["data"]["id"]
    turn = @resources.insert("turn", { "attributes" => { "author" => "agent", "authorId" => "a1" },
                                       "relationships" => { "session" => ref("session", session) } })["id"]
    call = @resources.insert("tool-call",
                             { "attributes" => { "name" => "x" }, "relationships" => { "turn" => ref("turn", turn) } })["id"]
    links = { "turn" => ref("turn", turn), "toolCall" => ref("tool-call", call) }
    ids = [links, links, links.slice("turn"), links.slice("toolCall")].map do |relationships|
      @resources.insert("approval",
                        { "attributes" => { "kind" => "approval", "prompt" => "?" }, "relationships" => relationships })["id"]
    end
    ids.zip(%w[approve deny approve approve]) do |id, answer|
      assert_equal 200, request("PATCH", "/foreman/approvals/#{id}",
                                body: { "data" => { "type" => "approval", "attributes" => { "answer" => answer } } })[0]
    end
    event = { "type" => "tool.resume", "toolCall" => call, "turn" => turn }
    assert_equal [[session, event.merge("approval" => ids[0], "approved" => true)],
                  [session,
                   event.merge("approval" => ids[1], "approved" => false, "reason" => "The user denied the tool call.")]], events
  end

  def test_a_registry_write_has_its_own_rate_limit
    limits = { capacity: 1, refill_per_second: 0.001 }
    api_with_events(rate_limiter: H::RateLimiter.new(registry_writes: limits))
    assert_equal([201, 429], %w[a b].map { |name| create("tool", { "name" => name })[0] })
    assert_equal 201, create("session", { "mode" => "strict" })[0]
    assert_equal 200, request("GET", "/foreman/tools")[0]
  end

  def test_the_reason_of_a_refused_token
    details = [nil, "bad"].map { |token| request("GET", "/foreman/tools", token: token)[2]["errors"][0]["detail"] }
    assert_equal ["The request has no bearer token.", "The server refuses the token."], details
  end
end

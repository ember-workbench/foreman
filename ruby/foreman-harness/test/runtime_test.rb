# frozen_string_literal: true

require_relative "test_helper"

class RuntimeTest < Minitest::Test
  H = Foreman::Harness

  # A provider that gives the answers of a list, one for each call, and keeps the requests.
  class ListProvider
    attr_reader :requests

    def initialize(*answers)
      @answers = answers
      @requests = []
    end

    def chat(request, _cancel)
      @requests << request
      yield "Hi" if block_given?
      { "parts" => @answers.shift || [{ "type" => "text", "text" => "done" }], "stopReason" => "end_turn",
        "usage" => { "inputTokens" => 1000, "outputTokens" => 100, "cacheReadTokens" => 0, "cacheWriteTokens" => 0 } }
    end
  end

  def setup
    @resources = H::Resources.new
    @events = []
    bridge = Object.new
    events = @events
    bridge.define_singleton_method(:emit) { |_session, body| events << body }
    @bridge = bridge
  end

  def runtime(provider, **options)
    @runtime = H::Runtime.new(resources: @resources, bridge: @bridge, provider_for: ->(*) { provider },
                              spawn: ->(&work) { work.call }, **options)
  end

  def create(type, attributes, relationships = {})
    @resources.insert(type, { "attributes" => attributes, "relationships" => relationships })
  end

  def ref(type, id) = { "data" => { "type" => type, "id" => id } }

  def start(tools: [], budget: nil)
    tool_refs = tools.map { |tool| { "type" => "tool", "id" => tool["id"] } }
    agent = create("agent", { "name" => "a#{rand(1_000_000)}", "kind" => "loop", "model" => "m" },
                   { "tools" => { "data" => tool_refs } })
    session = create("session", { "mode" => "strict" }, budget ? { "budget" => ref("budget", budget["id"]) } : {})
    turn = create("turn", { "author" => "agent", "authorId" => agent["id"] }, { "session" => ref("session", session["id"]) })
    @runtime.start(turn, session["id"], [agent["id"]])
    [@resources.find("turn", turn["id"]), @resources.find("session", session["id"])]
  end

  def tool(name, approval)
    create("tool", { "name" => name, "approval" => approval, "execution" => "server" })
  end

  def use(name) = { "type" => "tool-use", "id" => "u-#{name}", "name" => name, "arguments" => { "x" => 1 } }

  def test_a_turn_runs_a_tool_and_gives_the_result_to_the_model
    provider = ListProvider.new([use("echo")])
    runtime(provider, tools: { "echo" => ->(arguments) { arguments } }, prices: { "m" => { "input" => 3, "output" => 15 } })
    turn, session = start(tools: [tool("echo", "auto")])
    assert_equal "done", turn["attributes"]["state"]
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal ["succeeded", { "x" => 1 }], [call["attributes"]["state"], call["attributes"]["result"]]
    second = provider.requests.last["messages"]
    assert_equal [{ "type" => "tool-use", "id" => call["id"], "name" => "echo", "arguments" => { "x" => 1 } }],
                 second[0]["parts"]
    assert_equal [{ "type" => "tool-result", "toolCall" => call["id"], "result" => { "x" => 1 }, "error" => nil }],
                 second[1]["parts"]
    assert_equal 2000, turn["attributes"]["usage"]["inputTokens"]
    assert_in_delta 0.009, turn["attributes"]["costUsd"]
    assert_in_delta 0.009, session["attributes"]["costUsd"]
    assert_equal "idle", session["attributes"]["state"]
    assert_includes @events, { "type" => "machine", "machine" => "tool-call", "id" => call["id"], "event" => "succeed",
                               "args" => [] }
    assert(@events.any? { |event| event["type"] == "token.delta" && event["text"] == "Hi" })
  end

  def test_bad_arguments_fail_the_call_before_the_approval
    provider = ListProvider.new([use("echo")])
    runs = 0
    runtime(provider, tools: { "echo" => ->(_) { runs += 1 } })
    echo = create("tool", { "name" => "echo", "approval" => "ask", "execution" => "server",
                            "inputSchema" => { "type" => "object", "properties" => { "x" => { "type" => "string" } },
                                               "required" => ["x"] } })
    turn, = start(tools: [echo])
    error = "The arguments of the tool echo are not valid: /x must be string. Correct the arguments and call the tool again."
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal ["failed", error], [call["attributes"]["state"], call["attributes"]["error"]]
    assert_equal 0, runs
    assert_empty @resources.list("approval", {})
    assert_equal "done", turn["attributes"]["state"]
    assert_equal [{ "type" => "tool-result", "toolCall" => call["id"], "result" => nil, "error" => error }],
                 provider.requests.last["messages"][1]["parts"]
  end

  def test_the_policy_deny_and_an_unknown_tool_deny_the_call
    runtime(ListProvider.new([use("rm"), use("nope")]))
    turn, = start(tools: [tool("rm", "deny")])
    states = @resources.list("tool-call", { "turn" => turn["id"] }).map { |call| call["attributes"]["state"] }
    assert_equal %w[denied denied], states
    assert_equal "done", turn["attributes"]["state"]
  end

  def test_a_tool_error_fails_the_call_and_the_model_sees_it
    provider = ListProvider.new([use("boom")])
    runtime(provider, tools: { "boom" => ->(_) { raise "No disk" } })
    turn, = start(tools: [tool("boom", "auto")])
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal %w[failed No\ disk], [call["attributes"]["state"], call["attributes"]["error"]]
    assert_equal "No disk", provider.requests.last["messages"].last["parts"][0]["error"]
  end

  def test_a_budget_stops_the_loop
    budget = create("budget", { "scope" => "session", "maxSteps" => 1 })
    runtime(ListProvider.new([use("echo")]), tools: { "echo" => ->(_) { 1 } })
    turn, session = start(tools: [tool("echo", "auto")], budget: budget)
    assert_equal "error", turn["attributes"]["state"]
    assert_equal 1, @resources.find("budget", budget["id"])["attributes"]["used"]["steps"]
    assert_equal "idle", session["attributes"]["state"]
    assert H::Runtime.spent?(@resources.find("budget", budget["id"]))
  end

  def test_a_denied_approval_denies_the_call_with_the_reason
    runtime(ListProvider.new([use("ask")]))
    @runtime.instance_variable_set(:@spawn, ->(&work) { Thread.new(&work) })
    turn, = start(tools: [tool("ask", "ask")])
    approval = wait_for { @resources.list("approval", { "turn" => turn["id"] }).first }
    assert_equal "awaitingHuman", wait_for { (t = @resources.find("turn", turn["id"]))["attributes"]["state"] == "awaitingHuman" && t }["attributes"]["state"]
    @runtime.resume(approval, false, "Not now")
    @runtime.wait
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal "denied", call["attributes"]["state"]
    assert_equal "done", @resources.find("turn", turn["id"])["attributes"]["state"]
  end

  # ADR 0109, as ADR 0124 on the Node server: no run of this process waits for the answer.
  def test_an_approval_after_a_restart_runs_the_tool_and_ends_the_turn
    provider = ListProvider.new([use("ask")])
    runtime(provider)
    first = @runtime
    first.instance_variable_set(:@spawn, ->(&work) { Thread.new(&work) })
    turn, session = start(tools: [tool("ask", "ask")])
    wait_for { @resources.find("turn", turn["id"])["attributes"]["state"] == "awaitingHuman" }
    approval = @resources.list("approval", { "turn" => turn["id"] }).first
    restarted = runtime(provider, tools: { "ask" => ->(_) { "ok" } })
    restarted.resume(approval, true)
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal %w[succeeded ok], [call["attributes"]["state"], call["attributes"]["result"]]
    ended = @resources.find("turn", turn["id"])["attributes"]
    assert_equal "error", ended["state"]
    refute_nil ended["endedAt"]
    assert_equal "idle", @resources.find("session", session["id"])["attributes"]["state"]
    results = @resources.list("message", { "turn" => turn["id"] }).select { |m| m["attributes"]["role"] == "tool" }
    assert_equal [call["id"]], results.flat_map { |m| m["attributes"]["parts"].map { |part| part["toolCall"] } }
  ensure
    first&.shutdown
  end

  def test_a_stop_ends_a_turn_that_waits_for_an_approval
    runtime(ListProvider.new([use("ask")]))
    @runtime.instance_variable_set(:@spawn, ->(&work) { Thread.new(&work) })
    turn, = start(tools: [tool("ask", "ask")])
    wait_for { @resources.list("approval", { "turn" => turn["id"] }).first }
    stopped = @runtime.stop(turn["id"])
    @runtime.wait
    assert_equal "cancelled", stopped["attributes"]["state"]
    assert_equal "cancelled", @resources.list("tool-call", { "turn" => turn["id"] }).first["attributes"]["state"]
    assert_equal "cancelled", @resources.find("turn", turn["id"])["attributes"]["state"]
    assert_equal stopped, @runtime.stop(turn["id"])
  end

  def test_a_webhook_tool_posts_the_arguments
    posted = []
    webhooks = H::Webhooks.new(allow: ["tools.test"], secret: "s", resolver: ->(_) { ["93.184.216.34"] },
                               transport: lambda { |url, _headers, body|
      posted << [url, JSON.parse(body)]
      [200, '{"rows":2}']
    })
    runtime(ListProvider.new([use("rows")]), webhooks: webhooks)
    hook_tool = create("tool", { "name" => "rows", "approval" => "auto", "execution" => "webhook",
                                 "webhookUrl" => "https://tools.test/rows" })
    turn, session = start(tools: [hook_tool])
    call = @resources.list("tool-call", { "turn" => turn["id"] }).first
    assert_equal({ "rows" => 2 }, call["attributes"]["result"])
    assert_equal "https://tools.test/rows", posted.first[0]
    # The body of the Node server (ADR 0194).
    assert_equal({ "session" => session["id"], "turn" => turn["id"], "toolCall" => call["id"], "name" => "rows",
                   "arguments" => { "x" => 1 } }, posted.first[1])
  end

  # ADR 0105: the pairing rule of modelHistory. A stopped turn left a call with no result.
  def test_the_history_leaves_out_a_call_with_no_result_and_unsigned_thinking
    provider = ListProvider.new
    runtime(provider)
    agent = create("agent", { "name" => "pairing", "kind" => "loop", "model" => "m" })
    session = create("session", { "mode" => "strict" })
    old = create("turn", { "author" => "agent", "authorId" => agent["id"], "state" => "cancelled" },
                 { "session" => ref("session", session["id"]) })
    call = create("tool-call", { "name" => "slow", "arguments" => {}, "state" => "cancelled" },
                  { "turn" => ref("turn", old["id"]) })
    create("message", { "role" => "assistant",
                        "parts" => [{ "type" => "thinking", "text" => "hm", "signature" => nil },
                                    { "type" => "text", "text" => "Let me look." },
                                    { "type" => "tool-call", "toolCall" => call["id"] }] },
           { "turn" => ref("turn", old["id"]) })
    create("message", { "role" => "assistant", "parts" => [{ "type" => "thinking", "text" => "only", "signature" => nil }] },
           { "turn" => ref("turn", old["id"]) })
    create("message", { "role" => "tool",
                        "parts" => [{ "type" => "tool-result", "toolCall" => "gone", "result" => 1, "error" => nil }] },
           { "turn" => ref("turn", old["id"]) })
    turn = create("turn", { "author" => "agent", "authorId" => agent["id"] }, { "session" => ref("session", session["id"]) })
    @runtime.start(turn, session["id"], [agent["id"]])
    assert_equal [{ "role" => "assistant", "parts" => [{ "type" => "text", "text" => "Let me look." }] }],
                 provider.requests.first["messages"]
  end

  def wait_for
    100.times do
      value = yield
      return value if value

      sleep 0.01
    end
    flunk "The condition did not come true."
  end

  def test_a_turn_whose_agent_is_gone_fails
    runtime(ListProvider.new)
    agent = create("agent", { "name" => "one", "kind" => "loop" })
    session = create("session", { "mode" => "strict" })
    turn = create("turn", { "author" => "agent", "authorId" => agent["id"] }, { "session" => ref("session", session["id"]) })
    @resources.delete("agent", agent["id"])
    @runtime.start(turn, session["id"], [agent["id"]])
    ended = @resources.find("turn", turn["id"])["attributes"]
    assert_equal "error", ended["state"]
    refute_nil ended["endedAt"]
    assert_equal "idle", @resources.find("session", session["id"])["attributes"]["state"]
    failure = @events.find { |event| event["event"] == "fail" }
    assert_equal ["No agent has the id #{agent['id']}."], failure["args"]
  end

  def test_a_failure_after_a_tool_ran_leaves_no_open_call
    runtime(ListProvider.new([use("odd")]), tools: { "odd" => ->(_) { -> {} } }) # The store cannot keep a Proc.
    turn, session = start(tools: [tool("odd", "auto")])
    assert_equal %w[error idle], [turn["attributes"]["state"], session["attributes"]["state"]]
    assert_equal "cancelled", @resources.list("tool-call", { "turn" => turn["id"] }).first["attributes"]["state"]
  end

  # A provider that streams a part of an answer, and then runs the block.
  class CutProvider
    def initialize(&work) = @work = work

    def chat(_request, cancel)
      yield "The answer "
      yield "is"
      @work.call(cancel)
      cancel.check!
    end
  end

  def parts_of(turn)
    @resources.list("message", { "turn" => turn["id"] }).map { |message| message["attributes"].values_at("role", "parts") }
  end

  def test_the_text_so_far_stays_when_the_model_fails
    runtime(CutProvider.new { raise "No line." })
    turn, = start
    assert_equal "error", turn["attributes"]["state"]
    assert_equal [["assistant", [{ "type" => "text", "text" => "The answer is" }]]], parts_of(turn)
  end

  def test_the_text_so_far_stays_after_a_stop
    runtime(CutProvider.new { @runtime.stop(@resources.list("turn")[0]["id"]) })
    turn, = start
    assert_equal "cancelled", turn["attributes"]["state"]
    assert_equal [["assistant", [{ "type" => "text", "text" => "The answer is" }]]], parts_of(turn)
  end

  def test_a_result_or_an_error_that_is_not_json_fails_the_call
    provider = ListProvider.new([use("photo"), use("count"), use("latin"), use("bytes"), use("silent")])
    latin = "Caf\xE9".dup.force_encoding("ISO-8859-1")
    silent = ->(_) { raise ArgumentError, "" }
    runtime(provider, tools: { "photo" => ->(_) { "\x89PNG\xFF".b }, "count" => ->(_) { { "n" => Float::NAN } },
                               "latin" => ->(_) { raise latin }, "bytes" => ->(_) { raise "No \xFF".b }, "silent" => silent })
    turn, = start(tools: %w[photo count latin bytes silent].map { |name| tool(name, "auto") })
    assert_equal "done", turn["attributes"]["state"]
    calls = @resources.list("tool-call", { "turn" => turn["id"] }).map { |call| call["attributes"].values_at("state", "result", "error") }
    assert_equal [["failed", nil, "The result of the tool photo is not JSON."], ["failed", nil, "The result of the tool count is not JSON."],
                  ["failed", nil, "Caf\u00e9"], ["failed", nil, "No \uFFFD"], %w[failed] + [nil, "ArgumentError"]], calls
    JSON.generate(calls)
  end

  def test_the_runtime_keeps_only_the_threads_of_the_runs_that_go_on
    runtime(ListProvider.new)
    threads = []
    @runtime.instance_variable_set(:@spawn, ->(&work) { Thread.new(&work).tap { |thread| threads << thread } })
    3.times do
      start
      threads.last.join
    end
    assert_equal [threads.last], @runtime.instance_variable_get(:@threads)
  end
end

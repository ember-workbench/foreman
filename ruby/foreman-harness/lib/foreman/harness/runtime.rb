# frozen_string_literal: true

require "json"
require "monitor"
require "securerandom"

module Foreman
  module Harness
    # The agent runtime (ADR 0130): it runs agent turns with the built-in loop, keeps the
    # session, turn and tool-call machines in the `state` of their resources, and sends the
    # machine events to the room of the session.
    #
    #   runtime = Foreman::Harness::Runtime.new(
    #     resources: resources, bridge: bridge,
    #     provider_for: ->(agent, provider) { Foreman::Harness::AnthropicProvider.new(api_key: key) },
    #     tools: { "time" => ->(arguments) { Time.now.utc.iso8601 } }
    #   )
    #
    # Options: `provider_for(agent, provider_record)` gives the provider of an agent (with none,
    # the runtime does not run agents). `tools` has the handlers of the tools with `execution:
    # server`. `webhooks` (a Webhooks) calls the tools with `execution: webhook`. `prices` is
    # { model => { "input", "output", "cacheRead", "cacheWrite" } } in USD for each million
    # tokens. `spawn` runs a block in the background. `tool_timeout` is the wait in seconds for a
    # client tool.
    class Runtime
      FINAL_TURN = Machines::Turn::FINAL
      BUSY = %w[agentTurn handoff].freeze
      RESTARTED = "The server restarted during the turn. Start a new turn to go on."
      # A spent budget: the turn fails with this message.
      class BudgetSpent < StandardError; end
      # The context of one agent turn: the ids and objects that each step of the loop needs.
      TurnRun = Struct.new(:session_id, :turn, :machine, :cancel)
      private_constant :TurnRun

      def initialize(resources:, bridge: nil, provider_for: nil, tools: {}, webhooks: nil, tracer: nil, prices: {},
                     spawn: ->(&work) { Thread.new(&work) }, max_steps: 20, tool_timeout: 300)
        @resources = resources
        @bridge = bridge
        @provider_for = provider_for
        @tools = tools
        @webhooks = webhooks
        @tracer = tracer
        @prices = prices
        @spawn = spawn
        @max_steps = max_steps
        @tool_timeout = tool_timeout
        @lock = Monitor.new
        @signals = {}
        @answers = {}
        @threads = []
      end

      # True when the runtime can run agents (it has `provider_for`).
      def runs_agents? = !@provider_for.nil?

      # True when an agent turn of the session runs.
      def busy?(session) = BUSY.include?(session["attributes"]["state"])

      # True when a budget has no room for one more model call.
      def self.spent?(budget)
        limits = budget["attributes"]
        used = limits["used"]
        { "maxSteps" => "steps", "maxInputTokens" => "inputTokens", "maxOutputTokens" => "outputTokens",
          "maxCostUsd" => "costUsd" }.any? { |limit, field| !limits[limit].nil? && used[field] >= limits[limit] }
      end

      # The budget of a session, or nil.
      def budget_of(session)
        id = session.dig("relationships", "budget", "data", "id")
        id && @resources.get("budget", id)
      end

      # Starts an agent turn: the session gets the mode of the turn and fires `submit`, and the
      # agents run in order in the background. Gives the turn.
      def start(turn, session_id, agents)
        cancel = CancelSignal.new
        @lock.synchronize do
          session = @resources.find("session", session_id)
          machine = session_machine(session)
          mode = turn["attributes"]["mode"]
          fire_session(session_id, machine, "setMode", mode) if mode && mode != machine.mode
          fire_session(session_id, machine, "submit", agents)
          @signals[turn["id"]] = cancel
        end
        thread = @spawn.call { run_agents(turn, session_id, agents, cancel) }
        @lock.synchronize { @threads = @threads.select(&:alive?) << thread } if thread.is_a?(Thread)
        turn
      end

      # Stops a turn: the run stops, the turn and its running tool calls go to `cancelled`, and
      # the session goes to `idle`. A turn that has ended does not change. Gives the turn.
      def stop(turn_id)
        @lock.synchronize do
          turn = @resources.find("turn", turn_id)
          return turn if FINAL_TURN.include?(turn["attributes"]["state"])

          @signals.delete(turn_id)&.cancel!
          @answers.each_value { |answer| answer[:queue] << :cancelled if answer[:turn] == turn_id }
          session_id = turn.dig("relationships", "session", "data", "id")
          cancel_tool_calls(session_id, turn_id)
          stopped = fire(session_id, ["turn", turn_id], Machines::Turn.new(turn["attributes"]["state"]), "cancel",
                         extra: { "humanKind" => nil, "endedAt" => @resources.now })
          stop_session(session_id)
          stopped
        end
      end

      # Wakes the tool call that waits for this approval (ADR 0130). When no run of this process
      # waits for it (after a restart), the call runs or is denied, its result goes to the
      # history, the turn fails and the session goes idle (ADR 0109, as ADR 0124 in Node).
      def resume(approval, approved, reason = nil)
        answer = @lock.synchronize { @answers[approval["id"]] }
        return answer[:queue] << { approved: approved, reason: reason } if answer

        resume_orphan(approval, approved, reason) if runs_agents?
      end

      # Waits until each run in the background ends. For tests and a clean shutdown.
      def wait(timeout = 10)
        threads = @lock.synchronize { @threads.dup }
        threads.each { |thread| thread.join(timeout) }
        @lock.synchronize { @threads -= threads }
      end

      # Stops each run, wakes each wait for an approval, and waits for the end of each run.
      def shutdown
        @lock.synchronize do
          @signals.each_value(&:cancel!)
          @answers.each_value { |answer| answer[:queue] << :cancelled }
        end
        wait
      end

      private

      def cancel_tool_calls(session_id, turn_id)
        @resources.list("tool-call", { "turn" => turn_id }).each do |call|
          machine = Machines::ToolCall.new(call["attributes"]["state"])
          fire(session_id, ["tool-call", call["id"]], machine, "cancel") unless machine.final?
        end
      end

      # Stops the session when it is busy. Does nothing for a session that does not exist.
      def stop_session(session_id)
        session = session_id && @resources.get("session", session_id)
        fire_session(session_id, session_machine(session), "stop") if session && busy?(session)
      end

      def resume_orphan(approval, approved, reason)
        call = (id = approval.dig("relationships", "toolCall", "data", "id")) && @resources.get("tool-call", id)
        turn = (id = approval.dig("relationships", "turn", "data", "id")) && @resources.get("turn", id)
        return if call.nil? || turn.nil? || FINAL_TURN.include?(turn["attributes"]["state"])
        return unless call["attributes"]["state"] == "awaitingApproval"

        session_id = turn.dig("relationships", "session", "data", "id")
        turn_machine = Machines::Turn.new(pending_tools: [call["id"]])
        fire(session_id, ["turn", turn["id"]], turn_machine, "answerHuman", extra: { "humanKind" => nil })
        result, error = orphan_result(session_id, turn, call, { approved: approved, reason: reason })
        @resources.insert("message", { "attributes" => { "role" => "tool", "parts" => [
                                         { "type" => "tool-result", "toolCall" => call["id"], "result" => result, "error" => error }
                                       ] },
                                       "relationships" => { "turn" => { "data" => { "type" => "turn", "id" => turn["id"] } } } })
        fire(session_id, ["turn", turn["id"]], turn_machine, "receiveToolResult", call["id"])
        fire(session_id, ["turn", turn["id"]], turn_machine, "fail", RESTARTED, extra: { "endedAt" => @resources.now })
        session = @resources.get("session", session_id)
        fire_session(session_id, session_machine(session), "stop") if session && busy?(session)
      end

      # Runs or denies the tool call of an orphan approval. Gives [result, error message or nil].
      def orphan_result(session_id, turn, call, answer)
        machine = Machines::ToolCall.new(call["attributes"]["state"])
        tool = (id = call.dig("relationships", "tool", "data", "id")) && @resources.get("tool", id)
        unless answer[:approved] && tool
          error = answer[:reason] || "The tool of the call does not exist."
          fire(session_id, ["tool-call", call["id"]], machine, "deny", error)
          return [nil, error]
        end
        fire(session_id, ["tool-call", call["id"]], machine, "approve")
        result, error = execute(session_id, turn, tool, call)
        fire(session_id, ["tool-call", call["id"]], machine, error ? "fail" : "succeed", *[error].compact,
             extra: { "result" => result, "error" => error })
        [result, error]
      end

      def session_machine(session)
        Machines::Session.new(session["attributes"]["state"], mode: session["attributes"]["mode"])
      end

      def fire_session(session_id, machine, event, *args)
        fire(session_id, ["session", session_id], machine, event, *args, extra: event == "setMode" ? { "mode" => args[0] } : {})
      end

      # Fires an event on the machine of a resource, keeps the new state, and sends the machine
      # event. `resource` is [type, id]. A turn in a final state refuses each event with Cancelled.
      def fire(session_id, resource, machine, event, *args, extra: {})
        type, id = resource
        @lock.synchronize do
          raise Cancelled, "The turn has ended." if type == "turn" && ended?(@resources.get("turn", id))

          record = @resources.find(type, id)

          machine.state = record["attributes"]["state"]
          machine.fire(event, *args)
          patched = @resources.patch(type, id, extra.merge("state" => machine.state))
          @bridge&.emit(session_id, { "type" => "machine", "machine" => type, "id" => id, "event" => event,
                                      "args" => args.compact })
          patched
        end
      end

      # A turn that is deleted has ended also.
      def ended?(turn) = turn.nil? || FINAL_TURN.include?(turn["attributes"]["state"])

      def run_agents(turn, session_id, agents, cancel)
        current = turn
        agents.each_with_index do |agent_id, index|
          current = next_turn(current, session_id, agent_id, cancel) if index.positive?
          break unless run_turn(current, session_id, agent_id, cancel) == "done"

          agent_done(session_id, agents.drop(index))
        end
      rescue Cancelled
        nil
      rescue StandardError => e
        fail_turn(session_id, current, Machines::Turn.new, e)
      ensure
        end_run(session_id, cancel)
      end

      # Ends a run: the session stops, unless a stop already did it.
      def end_run(session_id, cancel)
        @lock.synchronize do
          @signals.delete_if { |_, signal| signal.equal?(cancel) }
          session = @resources.get("session", session_id)
          fire_session(session_id, session_machine(session), "stop") if session && busy?(session) && !cancel.cancelled?
        end
      end

      # Tells the session that an agent is done. `queue` has the agents that are left, with the
      # one that is done first.
      def agent_done(session_id, queue)
        @lock.synchronize do
          session = @resources.get("session", session_id)
          next unless session && busy?(session)

          machine = Machines::Session.new(session["attributes"]["state"], mode: session["attributes"]["mode"], queue: queue)
          fire_session(session_id, machine, "agentDone")
        end
      end

      def next_turn(previous, session_id, agent_id, cancel)
        @lock.synchronize do
          raise Cancelled, "The turn was stopped." if cancel.cancelled?

          turn = @resources.insert("turn", {
                                     "attributes" => { "author" => "agent", "authorId" => agent_id,
                                                       "mode" => previous["attributes"]["mode"] },
                                     "relationships" => {
                                       "session" => { "data" => { "type" => "session", "id" => session_id } },
                                       "parent" => { "data" => { "type" => "turn", "id" => previous["id"] } }
                                     }
                                   })
          @signals[turn["id"]] = cancel
          turn
        end
      end

      # Runs one agent turn with the loop. Gives the final state of the turn.
      def run_turn(turn, session_id, agent_id, cancel)
        agent = @resources.find("agent", agent_id)
        name = agent["attributes"]["name"]
        attributes = { Telemetry::OPERATION_NAME => Telemetry::INVOKE_AGENT, Telemetry::AGENT_NAME => name,
                       Telemetry::AGENT_ID => agent_id, Telemetry::CONVERSATION_ID => session_id,
                       Telemetry::TURN_ID => turn["id"] }
        attributes[Telemetry::REQUEST_MODEL] = agent["attributes"]["model"] if agent["attributes"]["model"]
        Telemetry.span(@tracer, "#{Telemetry::INVOKE_AGENT} #{name}", :internal, attributes) do |span|
          loop_turn(turn, session_id, agent, cancel).tap { |state| span.set_attribute(Telemetry::TURN_STATE, state) }
        end
      end

      def loop_turn(turn, session_id, agent, cancel)
        machine = Machines::Turn.new
        fire(session_id, ["turn", turn["id"]], machine, "stream", extra: { "startedAt" => @resources.now })
        provider = @provider_for.call(agent, related_provider(agent))
        tools = related(agent, "tools", "tool")
        run = TurnRun.new(session_id, turn, machine, cancel)
        started = monotonic
        @max_steps.times do
          check_budget(session_id, started)
          response = chat(run, provider, agent, tools)
          uses = response["parts"].select { |part| part["type"] == "tool-use" }
          return finish(session_id, turn, machine) if uses.empty?

          store_tool_results(turn, uses.map { |use| run_tool(run, tools, use) })
        end
        raise BudgetSpent, "The turn used its #{@max_steps} steps."
      rescue Cancelled
        "cancelled"
      rescue StandardError => e
        fail_turn(session_id, turn, machine, e)
      end

      # Fails the turn with the message of the error, and cancels its open tool calls. Gives the
      # final state of the turn.
      def fail_turn(session_id, turn, machine, error)
        cancel_tool_calls(session_id, turn["id"])
        fire(session_id, ["turn", turn["id"]], machine, "fail", text_of(error),
             extra: { "humanKind" => nil, "endedAt" => @resources.now })
        "error"
      rescue Cancelled
        "cancelled"
      end

      def related_provider(agent)
        id = agent.dig("relationships", "provider", "data", "id")
        id && @resources.get("provider", id)
      end

      def store_tool_results(turn, results)
        @resources.insert("message", { "attributes" => { "role" => "tool", "parts" => results },
                                       "relationships" => { "turn" => { "data" => { "type" => "turn", "id" => turn["id"] } } } })
      end

      def finish(session_id, turn, machine)
        fire(session_id, ["turn", turn["id"]], machine, "finish", extra: { "endedAt" => @resources.now })
        "done"
      end

      def related(record, name, type)
        Array(record.dig("relationships", name, "data")).filter_map { |identifier| @resources.get(type, identifier["id"]) }
      end

      def monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      def check_budget(session_id, started)
        session = @resources.find("session", session_id)
        budget = budget_of(session)
        return if budget.nil?
        raise BudgetSpent, "The budget of the session is spent." if self.class.spent?(budget)

        timeout = budget["attributes"]["timeoutMs"]
        raise BudgetSpent, "The turn ran longer than the budget allows." if timeout && (monotonic - started) * 1000 > timeout
      end

      # One model call: it writes the assistant message and adds the usage.
      def chat(run, provider, agent, tools)
        session_id = run.session_id
        turn = run.turn
        model = agent["attributes"]["model"]
        request = { "model" => model, "system" => agent["attributes"]["instructions"],
                    "messages" => history(session_id),
                    "tools" => tools.map { |tool| tool["attributes"].slice("name", "description", "inputSchema") } }
        message_id = SecureRandom.uuid
        response = streamed_chat(run, provider, request, message_id)
        account(session_id, turn["id"], model, response["usage"])
        store_message(turn, message_id, response["parts"])
        response
      end

      # Calls the provider. When a stop or an error cuts the answer, the store keeps the text that
      # the clients have.
      def streamed_chat(run, provider, request, message_id)
        texts = []
        traced_chat(run, provider, request, message_id, texts).tap { run.cancel.check! }
      rescue StandardError
        text = texts.join
        kept = !text.empty? && @resources.get("turn", run.turn["id"])
        store_message(run.turn, message_id, [{ "type" => "text", "text" => text }]) if kept
        raise
      end

      # Calls the provider in a `chat` span, and sends the text of the model to the room and to
      # `texts`.
      def traced_chat(run, provider, request, message_id, texts)
        model = request["model"]
        attributes = { Telemetry::OPERATION_NAME => Telemetry::CHAT }
        attributes[Telemetry::REQUEST_MODEL] = model if model
        Telemetry.span(@tracer, "#{Telemetry::CHAT} #{model}".strip, :client, attributes) do |span|
          provider.chat(request, run.cancel) do |text|
            texts << text
            @bridge&.emit(run.session_id,
                          { "type" => "token.delta", "turn" => run.turn["id"], "message" => message_id, "text" => text })
          end.tap do |answer|
            span.set_attribute(Telemetry::INPUT_TOKENS, answer["usage"]["inputTokens"])
            span.set_attribute(Telemetry::OUTPUT_TOKENS, answer["usage"]["outputTokens"])
          end
        end
      end

      # The history of the session for the model: the messages of its turns, in order. A
      # tool-call part becomes a tool-use part with the name and the arguments of the call. The
      # pairing rule of modelHistory (ADR 0105): a call with no result (a stopped turn) and a
      # result with no call are left out, because the model APIs refuse them. Thinking with no
      # signature, and an assistant message with only thinking, are left out too.
      def history(session_id)
        messages = @resources.list("turn", { "session" => session_id }).flat_map do |turn|
          @resources.list("message", { "turn" => turn["id"] }).map { |message| message["attributes"] }
        end
        history = []
        index = 0
        while index < messages.length
          message = messages[index]
          index += 1
          history << { "role" => "user", "parts" => message["parts"] } if message["role"] == "user"
          next unless message["role"] == "assistant"

          results, index = tool_results(messages, index)
          history.concat(assistant_history(message["parts"], results))
        end
        history
      end

      # The tool-result parts of the tool messages that start at `index`, by tool call, and the
      # index after them.
      def tool_results(messages, index)
        results = {}
        while index < messages.length && messages[index]["role"] == "tool"
          messages[index]["parts"].each { |part| results[part["toolCall"]] = part if part["type"] == "tool-result" }
          index += 1
        end
        [results, index]
      end

      # One assistant message and the results of its calls, for the model: [] or the assistant
      # message, and the user message with the results.
      def assistant_history(parts, results)
        thinking = parts.select { |part| part["type"] == "thinking" && part["signature"] }
        others = parts.reject { |part| %w[thinking tool-call].include?(part["type"]) }
        uses = parts.filter_map do |part|
          next unless part["type"] == "tool-call" && results.key?(part["toolCall"])

          call = @resources.get("tool-call", part["toolCall"])
          call && { "type" => "tool-use", "id" => call["id"], "name" => call["attributes"]["name"],
                    "arguments" => call["attributes"]["arguments"] }
        end
        return [] if others.empty? && uses.empty?

        answer = [{ "role" => "assistant", "parts" => thinking + others + uses }]
        answer << { "role" => "user", "parts" => uses.map { |use| results[use["id"]] } } unless uses.empty?
        answer
      end

      # Keeps the assistant message. Each tool-use part gets a tool-call resource first.
      def store_message(turn, message_id, parts)
        turn_ref = { "data" => { "type" => "turn", "id" => turn["id"] } }
        stored = parts.map do |part|
          next part unless part["type"] == "tool-use"

          part["toolCall"] = SecureRandom.uuid
          { "type" => "tool-call", "toolCall" => part["toolCall"] }
        end
        @resources.insert("message", { "id" => message_id, "attributes" => { "role" => "assistant", "parts" => stored },
                                       "relationships" => { "turn" => turn_ref } })
      end

      def account(session_id, turn_id, model, usage)
        cost = cost_of(model, usage)
        @lock.synchronize do
          add_usage("turn", turn_id, usage, cost)
          session = add_usage("session", session_id, usage, cost)
          budget = budget_of(session)
          add_usage("budget", budget["id"], usage, cost, steps: true) if budget
        end
      end

      # Adds the usage and the cost to a turn, a session or a budget. Gives the new record.
      def add_usage(type, id, usage, cost, steps: false)
        record = @resources.find(type, id)
        return add_budget_usage(record, usage, cost, steps) if type == "budget"

        total = summed_usage(record["attributes"]["usage"], usage)
        @resources.patch(type, id, { "usage" => total, "costUsd" => (record["attributes"]["costUsd"] || 0) + cost })
      end

      def add_budget_usage(record, usage, cost, steps)
        total = summed_usage(record["attributes"]["used"], usage)
        total["costUsd"] += cost
        total["steps"] += 1 if steps
        @resources.patch("budget", record["id"], { "used" => total })
      end

      def summed_usage(current, usage)
        total = current || Resources::NO_USAGE.dup
        total.merge(usage.to_h { |key, value| [key, total[key].to_i + value] })
      end

      def cost_of(model, usage)
        price = @prices[model]
        return 0 if price.nil?

        fresh = usage["inputTokens"] - usage["cacheReadTokens"] - usage["cacheWriteTokens"]
        ((fresh * price.fetch("input", 0)) + (usage["outputTokens"] * price.fetch("output", 0)) +
         (usage["cacheReadTokens"] * price.fetch("cacheRead", 0)) +
         (usage["cacheWriteTokens"] * price.fetch("cacheWrite", 0))) / 1_000_000.0
      end

      # Runs one tool call of the model with the approval policy of its tool. Gives the
      # tool-result part.
      def run_tool(run, tools, use)
        session_id = run.session_id
        turn = run.turn
        tool = tools.find { |candidate| candidate["attributes"]["name"] == use["name"] }
        call = insert_tool_call(turn, tool, use)
        id = call["id"]
        fire(session_id, ["turn", turn["id"]], run.machine, "requestTool", id)
        machine = Machines::ToolCall.new
        # The check comes before the approval, so nobody approves a call that cannot run.
        invalid = tool && Schema.tool_arguments_problem(use["name"], tool["attributes"]["inputSchema"], use["arguments"])
        result, error = if invalid
                          fail_invalid_call(session_id, id, machine, invalid)
                        elsif approved?(run, tool, call, machine)
                          run_approved_call(session_id, turn, tool, call, machine)
                        else
                          [nil, machine.reason || "The tool call was denied."]
                        end
        fire(session_id, ["turn", turn["id"]], run.machine, "receiveToolResult", id)
        { "type" => "tool-result", "toolCall" => id, "result" => result, "error" => error }
      end

      def insert_tool_call(turn, tool, use)
        relationships = { "turn" => { "data" => { "type" => "turn", "id" => turn["id"] } } }
        relationships["tool"] = { "data" => { "type" => "tool", "id" => tool["id"] } } if tool
        @resources.insert("tool-call", { "id" => use["toolCall"], "relationships" => relationships,
                                         "attributes" => { "name" => use["name"], "arguments" => use["arguments"] } })
      end

      # Fails a call whose arguments are not valid. Gives [nil, error message].
      def fail_invalid_call(session_id, id, machine, invalid)
        fire(session_id, ["tool-call", id], machine, "run")
        fire(session_id, ["tool-call", id], machine, "fail", invalid, extra: { "result" => nil, "error" => invalid })
        [nil, invalid]
      end

      # Runs an approved call. Gives [result, error message or nil].
      def run_approved_call(session_id, turn, tool, call, machine)
        id = call["id"]
        fire(session_id, ["tool-call", id], machine, "run") if machine.state == "proposed"
        result, error = execute(session_id, turn, tool, call)
        fire(session_id, ["tool-call", id], machine, error ? "fail" : "succeed", *[error].compact,
             extra: { "result" => result, "error" => error })
        [result, error]
      end

      # The approval policy: auto runs, deny denies, ask waits for the answer of an approval.
      def approved?(run, tool, call, machine)
        policy = tool ? tool["attributes"]["approval"] : "deny"
        return true if policy == "auto"

        if policy == "deny"
          reason = tool ? "The tool policy denies the call." : "The agent has no tool #{call['attributes']['name']}."
          return answer_call(run.session_id, call, machine, { approved: false, reason: reason })
        end
        answer_call(run.session_id, call, machine, wait_for_approval(run, call, machine))
      end

      # Approves or denies the call. Gives true for an approval.
      def answer_call(session_id, call, machine, answer)
        if answer[:approved]
          fire(session_id, ["tool-call", call["id"]], machine, "approve")
        else
          fire(session_id, ["tool-call", call["id"]], machine, "deny", answer[:reason] || "The user denied the tool call.")
        end
        answer[:approved] ? true : false
      end

      def wait_for_approval(run, call, machine)
        session_id = run.session_id
        turn = run.turn
        queue = Queue.new
        approval = @lock.synchronize { request_approval(run, call, machine, queue) }
        answer = queue.pop
        @lock.synchronize { @answers.delete(approval["id"]) }
        raise Cancelled, "The turn was stopped." if answer == :cancelled || run.cancel.cancelled?

        fire(session_id, ["turn", turn["id"]], run.machine, "answerHuman", extra: { "humanKind" => nil })
        answer
      end

      # Makes the approval resource and sets the turn to wait for it. The caller holds the lock.
      def request_approval(run, call, machine, queue)
        turn = run.turn
        fire(run.session_id, ["tool-call", call["id"]], machine, "requestApproval")
        record = @resources.insert("approval", {
                                     "attributes" => { "kind" => "approval", "prompt" => "Run the tool #{call['attributes']['name']}?" },
                                     "relationships" => { "turn" => { "data" => { "type" => "turn", "id" => turn["id"] } },
                                                          "toolCall" => { "data" => { "type" => "tool-call", "id" => call["id"] } } }
                                   })
        @answers[record["id"]] = { queue: queue, turn: turn["id"] }
        fire(run.session_id, ["turn", turn["id"]], run.machine, "requestHuman", "approval", extra: { "humanKind" => "approval" })
        record
      end

      # Runs the tool. Gives [result, error message or nil].
      def execute(session_id, turn, tool, call)
        name = call["attributes"]["name"]
        arguments = call["attributes"]["arguments"]
        execution = tool["attributes"]["execution"]
        attributes = { Telemetry::OPERATION_NAME => Telemetry::EXECUTE_TOOL, Telemetry::TOOL_NAME => name,
                       Telemetry::TOOL_CALL_ID => call["id"], Telemetry::TOOL_EXECUTION => execution }
        Telemetry.span(@tracer, "#{Telemetry::EXECUTE_TOOL} #{name}", :internal, attributes) do
          outcome = case execution
                    when "server" then server_tool(name, arguments)
                    when "webhook" then webhook_tool(session_id, turn, tool, call)
                    else client_tool(session_id, turn, call)
                    end
          check_json(name, outcome[0])
          outcome
        end
      rescue StandardError => e
        [nil, text_of(e)]
      end

      # The store, the clients and the model get the result as JSON.
      def check_json(name, result)
        JSON.generate(result)
      rescue JSON::GeneratorError, EncodingError
        raise "The result of the tool #{name} is not JSON."
      end

      # The message of an error as UTF-8. The text of an operating system can have other bytes.
      def text_of(error)
        text = error.message.dup
        text.force_encoding(Encoding::UTF_8) if text.encoding == Encoding::BINARY
        text = text.encode(Encoding::UTF_8, invalid: :replace, undef: :replace).scrub
        text.empty? ? error.class.name : text
      end

      def server_tool(name, arguments)
        handler = @tools[name]
        handler ? [handler.call(arguments), nil] : [nil, "The server has no handler for the tool #{name}."]
      end

      def webhook_tool(session_id, turn, tool, call)
        return [nil, "The server has no webhook client."] if @webhooks.nil?

        body = { "session" => session_id, "turn" => turn["id"], "toolCall" => call["id"],
                 "name" => call["attributes"]["name"], "arguments" => call["attributes"]["arguments"] }
        [@webhooks.call(tool["attributes"]["webhookUrl"], body), nil]
      end

      def client_tool(session_id, turn, call)
        return [nil, "The server has no bridge for client tools."] if @bridge.nil?

        answer = @bridge.request_client_tool(session_id, { "toolCall" => call["id"], "turn" => turn["id"],
                                                           "name" => call["attributes"]["name"],
                                                           "arguments" => call["attributes"]["arguments"] },
                                             timeout: @tool_timeout)
        answer["ok"] ? [answer["result"], nil] : [nil, answer.dig("error", "message")]
      end
    end
  end
end

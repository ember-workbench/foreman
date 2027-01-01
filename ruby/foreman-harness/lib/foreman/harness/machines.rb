# frozen_string_literal: true

module Foreman
  module Harness
    # The session, turn and tool-call machines of ADR 0003, as tables of transitions (ADR 0130).
    # The state of a machine is the `state` attribute of its resource, so a machine restores
    # from its resource. The same events as @foreman-ts/machines.
    module Machines
      class InvalidTransition < StandardError; end

      # A machine: TRANSITIONS is { event => [[from states, to state, guard], ...] }. The first
      # row whose `from` has the state and whose guard is true applies. A nil `to` keeps the
      # state. ALWAYS rows apply after each event.
      class Base
        # The writer restores the state from a resource.
        attr_accessor :state

        def final? = self.class::FINAL.include?(state)

        def fire(event, *)
          row = self.class::TRANSITIONS.fetch(event, []).find do |from, _to, guard|
            from.include?(state) && (guard.nil? || guard.call(self))
          end
          raise InvalidTransition, "#{self.class.name}: no #{event} from #{state}" if row.nil?

          send(:"on_#{event}", *) if respond_to?(:"on_#{event}", true)
          @state = row[1] || state
          self.class::ALWAYS.each { |from, to, guard| @state = to if from.include?(state) && guard.call(self) }
          state
        end
      end

      # The machine of a session: who holds the next turn, and the queue of the agents.
      class Session < Base
        OPEN = %w[idle userTurn agentTurn handoff paused].freeze
        NEXT = ->(m) { m.queue.length > 1 }
        TRANSITIONS = {
          "claim" => [[%w[idle], "userTurn"]],
          "release" => [[%w[userTurn], "idle"]],
          "submit" => [[%w[idle userTurn], "agentTurn"]],
          "handOff" => [[%w[agentTurn], "handoff", ->(m) { %w[moderator handoff].include?(m.mode) }]],
          "acceptHandoff" => [[%w[handoff], "agentTurn"]],
          "agentDone" => [[%w[agentTurn], "agentTurn", NEXT], [%w[agentTurn], "idle", ->(m) { !NEXT.call(m) }]],
          "stop" => [[%w[agentTurn handoff], "idle"]],
          "pause" => [[%w[idle userTurn], "paused"]],
          "resume" => [[%w[paused], "idle"]],
          "setMode" => [[%w[idle], nil]],
          "close" => [[OPEN, "closed"]]
        }.freeze
        ALWAYS = [].freeze
        FINAL = %w[closed].freeze

        attr_reader :mode, :holder, :queue

        def initialize(state = "idle", mode: "strict", holder: nil, queue: [])
          super()
          @state = state
          @mode = mode
          @holder = holder
          @queue = queue
          @handoff_to = nil
        end

        private

        def on_claim(holder) = @holder = holder
        def on_release = @holder = nil

        def on_submit(agents)
          @queue = agents.dup
          @holder = agents.first
        end

        def on_handOff(agent) = @handoff_to = agent

        def on_acceptHandoff
          @queue = [@handoff_to, *@queue.drop(1)]
          @holder = @handoff_to
          @handoff_to = nil
        end

        def on_agentDone
          @queue = @queue.drop(1)
          @holder = @queue.first
        end

        def on_stop = clear
        def on_close = clear
        def on_pause = @holder = nil
        def on_setMode(mode) = @mode = mode

        def clear
          @queue = []
          @holder = @handoff_to = nil
        end
      end

      # The machine of a turn: the tool calls and the answer of a person that it waits for.
      class Turn < Base
        ACTIVE = %w[pending streaming awaitingTool awaitingHuman].freeze
        TRANSITIONS = {
          "stream" => [[%w[pending], "streaming"]],
          "requestTool" => [[%w[streaming awaitingTool], "awaitingTool"]],
          "receiveToolResult" => [[%w[awaitingTool], nil]],
          "requestHuman" => [[%w[streaming awaitingTool], "awaitingHuman"]],
          "answerHuman" => [[%w[awaitingHuman], "awaitingTool"]],
          "finish" => [[%w[streaming], "done"]],
          "fail" => [[ACTIVE, "error"]],
          "cancel" => [[ACTIVE, "cancelled"]]
        }.freeze
        # When the last tool call has its result, the model continues.
        ALWAYS = [[%w[awaitingTool], "streaming", ->(m) { m.pending_tools.empty? }]].freeze
        FINAL = %w[done error cancelled].freeze

        attr_reader :pending_tools, :human_kind, :error

        def initialize(state = "pending", pending_tools: [])
          super()
          @state = state
          @pending_tools = pending_tools
          @human_kind = nil
          @error = nil
        end

        private

        def on_requestTool(id) = @pending_tools |= [id]
        def on_receiveToolResult(id) = @pending_tools -= [id]
        def on_requestHuman(kind) = @human_kind = kind
        def on_answerHuman = @human_kind = nil

        def on_fail(message)
          @error = message
          on_cancel
        end

        def on_cancel
          @pending_tools = []
          @human_kind = nil
        end
      end

      # The machine of a tool call: its approval, then its run.
      class ToolCall < Base
        TRANSITIONS = {
          "requestApproval" => [[%w[proposed], "awaitingApproval"]],
          "approve" => [[%w[awaitingApproval], "running"]],
          "deny" => [[%w[proposed awaitingApproval], "denied"]],
          "run" => [[%w[proposed], "running"]],
          "succeed" => [[%w[running], "succeeded"]],
          "fail" => [[%w[running], "failed"]],
          "cancel" => [[%w[proposed awaitingApproval running], "cancelled"]]
        }.freeze
        ALWAYS = [].freeze
        FINAL = %w[succeeded failed denied cancelled].freeze

        attr_reader :reason

        def initialize(state = "proposed")
          super()
          @state = state
          @reason = nil
        end

        private

        def on_deny(reason = nil) = @reason = reason
        def on_fail(message) = @reason = message
      end
    end
  end
end

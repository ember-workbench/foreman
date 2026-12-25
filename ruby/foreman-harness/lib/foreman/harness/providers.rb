# frozen_string_literal: true

require "json"
require "net/http"
require "uri"

module Foreman
  module Harness
    # The run stops because of a stop request.
    class Cancelled < StandardError; end

    # The model provider gives an error. `status` is the HTTP status, or nil.
    class ProviderError < StandardError
      attr_reader :status

      def initialize(message, status = nil)
        super(message)
        @status = status
      end
    end

    # The cancel signal of one run (ADR 0130). A provider checks it between chunks. `wait`
    # blocks until a cancel, or until `timeout` seconds.
    class CancelSignal
      def initialize
        @lock = Mutex.new
        @done = ConditionVariable.new
        @cancelled = false
      end

      def cancelled? = @lock.synchronize { @cancelled }

      def cancel!
        @lock.synchronize do
          @cancelled = true
          @done.broadcast
        end
      end

      def wait(timeout = nil)
        @lock.synchronize { @done.wait(@lock, timeout) unless @cancelled }
        cancelled?
      end

      def check! = cancelled? && raise(Cancelled, "The turn was stopped.")
    end

    # The parts of the Foreman providers over HTTP with server-sent events (ADR 0130). The
    # `transport` is `call(url, headers, body) { |chunk| }` and gives the status. The default
    # transport uses Net::HTTP. Tests give a transport that reads a recording.
    class HttpProvider
      HTTP = lambda do |url, headers, body, &block|
        uri = URI(url)
        Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", read_timeout: 300) do |http|
          request = Net::HTTP::Post.new(uri, headers)
          request.body = body
          http.request(request) do |response|
            response.read_body(&block)
            return response.code.to_i
          end
        end
      end

      OLLAMA_URL = "http://localhost:11434/v1"

      # The stop reasons of a whole answer. With another reason, or with none, the answer can be cut.
      WHOLE = %w[tool_use end_turn pause_turn stop tool_calls function_call eos].freeze
      private_constant :WHOLE

      # A `provider_for` for the Runtime: it builds the provider of an agent from its `provider`
      # resource, with the key from the vault (`credentialRef`).
      def self.provider_for(vault, transport: HTTP)
        lambda do |_agent, provider|
          raise ProviderError, "The agent has no provider." if provider.nil?

          attributes = provider["attributes"]
          ref = attributes["credentialRef"]
          build_provider(attributes, ref && vault.resolve(ref), transport)
        end
      end

      def self.build_provider(attributes, key, transport)
        base_url = attributes["baseUrl"]
        case attributes["kind"]
        when "anthropic" then AnthropicProvider.new(api_key: key, base_url: base_url, transport: transport)
        when "openai", "openai-compatible" then OpenAIProvider.new(api_key: key, base_url: base_url, transport: transport)
        when "ollama" then OpenAIProvider.new(api_key: key, base_url: base_url || OLLAMA_URL, transport: transport)
        else raise ProviderError, "The server has no provider of the kind #{attributes['kind']}."
        end
      end
      private_class_method :build_provider

      def initialize(api_key:, base_url: nil, max_tokens: 4096, transport: HTTP)
        @api_key = api_key
        @base_url = (base_url || self.class::BASE_URL).delete_suffix("/")
        @max_tokens = max_tokens
        @transport = transport
      end

      private

      # Posts the body and gives each server-sent event (the JSON of its `data` line) to the
      # block. An answer that is not 2xx raises a ProviderError with the text of the body. Gives
      # true when the stream had the line `[DONE]`.
      def stream(path, headers, body, cancel)
        buffer = +""
        text = +""
        done = false
        status = @transport.call("#{@base_url}#{path}", headers.merge("content-type" => "application/json"),
                                 JSON.generate(body)) do |chunk|
          cancel.check!
          text << chunk
          buffer << chunk
          each_data(buffer) { |data| data == "[DONE]" ? done = true : yield(JSON.parse(data)) }
        end
        raise ProviderError.new(error_message(text), status) unless (200..299).cover?(status)

        done
      end

      # Takes each full line out of the buffer, and gives the text of the `data` lines.
      def each_data(buffer)
        while (line_end = buffer.index("\n"))
          line = buffer.slice!(0..line_end).strip
          yield line.delete_prefix("data:").strip if line.start_with?("data:")
        end
      end

      # A stream with no end is an answer that was cut: no tool of it must run.
      def check_ended(ended) = ended || raise(ProviderError, "The provider ended the answer too early.")

      def error_message(text)
        readable = text.dup.force_encoding(Encoding::UTF_8).scrub
        document = JSON.parse(readable)
        document = document.first if document.is_a?(Array)
        error = document["error"] if document.is_a?(Hash)
        error.is_a?(Hash) ? error["message"].to_s : readable
      rescue JSON::ParserError
        readable
      end

      def result_text(part) = part["error"] ? "Error: #{part['error']}" : JSON.generate(part["result"])

      # A call with no arguments looks the same as a call that the end of the answer cut.
      def check_not_cut(name, text, stop_reason)
        return if WHOLE.include?(stop_reason) || !text.strip.empty?

        raise ProviderError, "The answer stopped before the arguments of the tool #{name}."
      end

      # The arguments of a tool call. A cut answer has a part of the JSON.
      def parse_arguments(name, text)
        value = text.to_s.strip.empty? ? {} : JSON.parse(text)
        return value if value.is_a?(Hash)

        raise ProviderError, "The arguments of the tool #{name} are not a JSON object."
      rescue JSON::ParserError
        raise ProviderError, "The arguments of the tool #{name} are not a JSON object."
      end
    end

    # The Anthropic Messages API.
    class AnthropicProvider < HttpProvider
      BASE_URL = "https://api.anthropic.com"

      def chat(request, cancel, &on_text)
        body = { "model" => request["model"], "max_tokens" => @max_tokens, "stream" => true,
                 "messages" => request["messages"].map { |message| message_of(message) } }
        body["system"] = request["system"] if request["system"]
        tools = request["tools"] || []
        unless tools.empty?
          body["tools"] = tools.map do |tool|
            { "name" => tool["name"], "description" => tool["description"], "input_schema" => tool["inputSchema"] }
          end
        end
        headers = { "x-api-key" => @api_key, "anthropic-version" => "2023-06-01" }
        read(body, headers, cancel, &on_text)
      end

      private

      def read(body, headers, cancel, &on_text)
        state = { blocks: [], usage: Hash.new(0), stop_reason: nil, ended: false }
        stream("/v1/messages", headers, body, cancel) { |event| read_event(state, event, &on_text) }
        check_ended(state[:ended] || state[:stop_reason])
        answer(state)
      end

      # Adds one event of the stream to the blocks, the usage and the stop reason.
      def read_event(state, event, &on_text)
        blocks = state[:blocks]
        case event["type"]
        when "message_start" then add_usage(state[:usage], event["message"]["usage"])
        when "content_block_start" then blocks[event["index"]] = event["content_block"].merge("json" => +"")
        when "content_block_delta" then delta(blocks[event["index"]], event["delta"], &on_text)
        when "message_delta"
          state[:stop_reason] = event["delta"]["stop_reason"]
          add_usage(state[:usage], event["usage"] || {})
        when "message_stop" then state[:ended] = true
        when "error" then raise ProviderError, event["error"]["message"]
        end
      end

      # The answer of the provider from the data that the stream gave.
      def answer(state)
        usage = state[:usage]
        blocks = state[:blocks].compact
        last = blocks.last # A block that has another one after it is whole.
        check_not_cut(last["name"], last["json"], state[:stop_reason]) if last && last["type"] == "tool_use" && last["input"].to_h.empty?
        { "parts" => blocks.filter_map { |block| part_of(block) }, "stopReason" => state[:stop_reason],
          "usage" => { "inputTokens" => usage["input"] + usage["cacheRead"] + usage["cacheWrite"],
                       "outputTokens" => usage["output"], "cacheReadTokens" => usage["cacheRead"],
                       "cacheWriteTokens" => usage["cacheWrite"] } }
      end

      # The usage fields of Anthropic. `output_tokens` of message_delta is the total.
      def add_usage(usage, source)
        usage["input"] += source["input_tokens"].to_i
        usage["output"] = source["output_tokens"].to_i if source.key?("output_tokens")
        usage["cacheRead"] += source["cache_read_input_tokens"].to_i
        usage["cacheWrite"] += source["cache_creation_input_tokens"].to_i
      end

      def delta(block, delta, &on_text)
        case delta["type"]
        when "text_delta"
          block["text"] << delta["text"]
          on_text&.call(delta["text"])
        when "thinking_delta" then block["thinking"] << delta["thinking"]
        when "signature_delta" then block["signature"] << delta["signature"]
        when "input_json_delta" then block["json"] << delta["partial_json"]
        end
      end

      def part_of(block)
        case block["type"]
        when "text" then { "type" => "text", "text" => block["text"] }
        when "thinking" then { "type" => "thinking", "text" => block["thinking"], "signature" => block["signature"] }
        when "tool_use"
          { "type" => "tool-use", "id" => block["id"], "name" => block["name"],
            "arguments" => block["json"].empty? ? block["input"] : parse_arguments(block["name"], block["json"]) }
        end
      end

      def message_of(message)
        content = message["parts"].filter_map do |part|
          case part["type"]
          when "text" then { "type" => "text", "text" => part["text"] }
          when "thinking" then { "type" => "thinking", "thinking" => part["text"], "signature" => part["signature"] }
          when "tool-use" then { "type" => "tool_use", "id" => part["id"], "name" => part["name"], "input" => part["arguments"] }
          when "tool-result"
            { "type" => "tool_result", "tool_use_id" => part["toolCall"], "content" => result_text(part),
              "is_error" => !part["error"].nil? }
          end
        end
        { "role" => message["role"], "content" => content }
      end
    end

    # The OpenAI Chat Completions API, also for OpenAI-compatible servers and Ollama.
    class OpenAIProvider < HttpProvider
      BASE_URL = "https://api.openai.com/v1"

      def chat(request, cancel, &on_text)
        messages = request["system"] ? [{ "role" => "system", "content" => request["system"] }] : []
        request["messages"].each { |message| messages.concat(messages_of(message)) }
        body = { "model" => request["model"], "stream" => true, "stream_options" => { "include_usage" => true },
                 "messages" => messages }
        tools = request["tools"] || []
        unless tools.empty?
          body["tools"] = tools.map do |tool|
            { "type" => "function", "function" => { "name" => tool["name"], "description" => tool["description"],
                                                    "parameters" => tool["inputSchema"] } }
          end
        end
        headers = @api_key ? { "authorization" => "Bearer #{@api_key}" } : {}
        read(body, headers, cancel, &on_text)
      end

      private

      def read(body, headers, cancel, &on_text)
        state = { text: +"", calls: [], usage: {}, stop_reason: nil }
        done = stream("/chat/completions", headers, body, cancel) { |chunk| read_chunk(state, chunk, &on_text) }
        check_ended(done || state[:stop_reason])
        answer(state)
      end

      def read_chunk(state, chunk, &on_text)
        raise ProviderError, error_message(JSON.generate(chunk)) if chunk["error"]

        state[:usage] = chunk["usage"] if chunk["usage"]
        (chunk["choices"] || []).each do |choice|
          read_delta(choice["delta"] || {}, state[:text], state[:calls], &on_text)
          state[:stop_reason] = choice["finish_reason"] if choice["finish_reason"]
        end
      end

      # Adds the text and the tool call deltas of one choice to `text` and `calls`.
      def read_delta(delta, text, calls, &on_text)
        if delta["content"].is_a?(String) && !delta["content"].empty?
          text << delta["content"]
          on_text&.call(delta["content"])
        end
        (delta["tool_calls"] || []).each { |call| add_call(calls, call) }
      end

      # The answer of the provider from the data that the stream gave.
      def answer(state)
        text = state[:text]
        usage = state[:usage]
        parts = text.empty? ? [] : [{ "type" => "text", "text" => text }]
        state[:calls].compact.each do |call|
          check_not_cut(call["name"], call["arguments"], state[:stop_reason])
          parts << { "type" => "tool-use", "id" => call["id"], "name" => call["name"],
                     "arguments" => parse_arguments(call["name"], call["arguments"]) }
        end
        cached = usage.dig("prompt_tokens_details", "cached_tokens").to_i
        { "parts" => parts, "stopReason" => state[:stop_reason],
          "usage" => { "inputTokens" => usage["prompt_tokens"].to_i, "outputTokens" => usage["completion_tokens"].to_i,
                       "cacheReadTokens" => cached, "cacheWriteTokens" => 0 } }
      end

      def add_call(calls, delta)
        call = calls[delta["index"]] ||= { "id" => nil, "name" => +"", "arguments" => +"" }
        call["id"] ||= delta["id"]
        function = delta["function"] || {}
        call["name"] << function["name"].to_s
        call["arguments"] << function["arguments"].to_s
      end

      def messages_of(message)
        parts = message["parts"]
        results = parts.select { |part| part["type"] == "tool-result" }
        uses = parts.select { |part| part["type"] == "tool-use" }
        text = parts.select { |part| part["type"] == "text" }.map { |part| part["text"] }.join
        out = results.map { |part| { "role" => "tool", "tool_call_id" => part["toolCall"], "content" => result_text(part) } }
        return out << assistant_message(text, uses) unless uses.empty?

        out << { "role" => message["role"], "content" => text } unless text.empty?
        out
      end

      def assistant_message(text, uses)
        calls = uses.map do |part|
          { "id" => part["id"], "type" => "function",
            "function" => { "name" => part["name"], "arguments" => JSON.generate(part["arguments"]) } }
        end
        { "role" => "assistant", "content" => text.empty? ? nil : text, "tool_calls" => calls }
      end
    end
  end
end

# frozen_string_literal: true

require "json"
require "rack"

module Foreman
  module Harness
    # The HTTP API of docs/protocol.md as a Rack app. Mount it at /foreman. Each request goes
    # through these steps, in order: the version, the token, the rate limit, the media type, and
    # the `authorize` hook (ADR 0027). The same rules as the Node server.
    #
    #   api = Foreman::Harness::Api.new(
    #     resources: Foreman::Harness::Resources.new(store: my_store),
    #     authenticate: ->(token) { User.find_by_token(token) },   # the principal, or nil
    #     authorize: ->(principal, action, resource) { true }      # action: list read create update delete
    #   )
    class Api
      NO_RUNNER = "This server has no agent runner."
      # The routes below an item: POST /turns/{id}/stop and /attachments/{id}/content.
      ITEM_ROUTES = [%w[turn stop], %w[attachment content]].freeze
      # The largest attachment, in bytes.
      MAX_UPLOAD_BYTES = 10 * 1024 * 1024
      # The largest page of a list (ADR 0132). A list with no `page[size]` has each resource.
      MAX_PAGE_SIZE = 1000

      # Hooks:
      # - `authenticate(token)` gives the principal of a bearer token, or nil to refuse it.
      # - `authorize(principal, action, resource)` gives true to allow the request. The resource
      #   is { "type" => type } or { "type" => type, "id" => id }.
      # - `run_turn(turn, session_id)` starts an agent turn. It replaces the built-in loop of
      #   `runtime` (a Runtime, ADR 0130). With neither, an agent turn fails.
      # - `on_answer(approval, approved)` gets each answer of an approval.
      # - `on_error(error)` gets each error that the API does not send to the client.
      # `bridge` (a Bridge) gets the machine event of an agent turn that fails. `tracer` is an
      # OpenTelemetry tracer (see Telemetry): each request gets a server span, and each run of
      # `run_turn` gets an `invoke_agent` span.
      def initialize(resources:, authenticate:, authorize: ->(*) { true }, rate_limiter: RateLimiter.new,
                     run_turn: nil, on_answer: nil, on_error: nil, bridge: nil, tracer: nil, runtime: nil,
                     contents: MemoryContents.new, max_upload_bytes: MAX_UPLOAD_BYTES)
        @resources = resources
        @authenticate = authenticate
        @authorize = authorize
        @limiter = rate_limiter
        @run_turn = run_turn
        @on_answer = on_answer
        @on_error = on_error
        @bridge = bridge
        @tracer = tracer
        @runtime = runtime || Runtime.new(resources: resources, bridge: bridge)
        @contents = contents
        @max_upload_bytes = max_upload_bytes
      end

      def call(env)
        path = env["PATH_INFO"].to_s
        method = env["REQUEST_METHOD"]
        route, type = route_of(path)
        attributes = { "http.request.method" => method, "http.route" => route,
                       "url.path" => "#{Protocol::API_BASE}#{path}" }
        attributes["foreman.resource.type"] = type if type
        Telemetry.span(@tracer, "#{method} #{route}", :server, attributes) do |span|
          answer_request(env, method, path).tap { |response| Telemetry.end_http(span, response[0]) }
        end
      end

      private

      def answer_request(env, method, path)
        if path == "/version" && method == "GET"
          return answer(200, { "versions" => Protocol::SUPPORTED_VERSIONS }, "application/json; charset=utf-8")
        end

        handle(env, method, path)
      rescue ResourceError => e
        problem(e.code, e.message, e.pointer && { "pointer" => e.pointer })
      rescue StandardError => e
        @on_error&.call(e)
        answer(500, { "errors" => [{ "status" => "500", "title" => "Internal error" }] })
      end

      # The route of a path below /foreman (/foreman/sessions/{id}) and its resource type.
      def route_of(path)
        return ["#{Protocol::API_BASE}#{path}", nil] if %w[/version /whoami].include?(path)

        segments = path.split("/", -1).drop(1)
        type = Resources.type_of_plural(segments[0].to_s)
        if action_route?(segments, type)
          return ["#{Protocol::API_BASE}/#{segments[0]}/{id}/#{segments[2]}", type]
        end
        return ["#{Protocol::API_BASE}/*", nil] if type.nil? || segments.length > 2

        item = segments.length == 2 && !segments[1].empty?
        ["#{Protocol::API_BASE}/#{segments[0]}#{item ? '/{id}' : ''}", type]
      end

      def handle(env, method, path)
        version, refusal = negotiate(env["HTTP_FOREMAN_VERSION"])
        return refusal if refusal

        principal, refusal = authenticate_request(env)
        return refusal if refusal

        segments = path.split("/", -1).drop(1)
        type = Resources.type_of_plural(segments[0].to_s)
        refusal = rate_limit_problem(method, principal, type) || media_type_problem(env, method, segments, type)
        return refusal if refusal

        status, headers, body = route(env, method, path, principal)
        [status, headers.merge("foreman-version" => version.to_s), body]
      end

      # Gives [version, nil], or [nil, the problem answer] for a header that has no version of this
      # server.
      def negotiate(value)
        header = { "header" => Protocol::VERSION_HEADER }
        versions = Protocol.parse_version_header(value)
        if versions.nil?
          return [nil, problem("bad-request", "#{Protocol::VERSION_HEADER} must be a list of versions.", header)]
        end

        version = Protocol.negotiate_version(versions)
        return [version, nil] if version

        [nil, problem("unsupported-version",
                      "This server supports the versions #{Protocol::SUPPORTED_VERSIONS.join(', ')}.", header)]
      end

      # Gives [principal, nil], or [nil, the problem answer] when the token fails.
      def authenticate_request(env)
        token = bearer(env["HTTP_AUTHORIZATION"])
        principal = token && @authenticate.call(token)
        return [principal, nil] if principal

        detail = token.nil? ? "The request has no bearer token." : "The server refuses the token."
        [nil, problem("unauthenticated", detail, nil, "www-authenticate" => "Bearer")]
      end

      # The problem answer for a request that the rate limiter refuses, or nil.
      def rate_limit_problem(method, principal, type)
        write = !%w[GET HEAD].include?(method)
        scope = write && type && Resources.registry_kind?(type) ? :registry_write : :request
        decision = @limiter.check(principal, scope)
        return if decision[:ok]

        problem("rate-limited", "Too many requests.", nil, "retry-after" => decision[:retry_after].to_s)
      end

      def action_route?(segments, type) = segments.length == 3 && ITEM_ROUTES.include?([type, segments[2]])

      # The problem answer for a body with a wrong media type, or nil.
      def media_type_problem(env, method, segments, type)
        # A stop has no body, and an upload has the media type of its file.
        return unless %w[POST PATCH].include?(method) && !action_route?(segments, type) && env["CONTENT_TYPE"].to_s.strip != Protocol::MEDIA_TYPE

        problem("unsupported-media-type", "The body must be #{Protocol::MEDIA_TYPE}.", { "header" => "Content-Type" })
      end

      def route(env, method, path, principal)
        segments = path.split("/", -1).drop(1)
        type = Resources.type_of_plural(segments[0].to_s)
        return whoami(principal) if path == "/whoami" && method == "GET"

        target = [type, item_id(segments), segments[2]].first(segments.length)
        answered = answer_route(env, method, target, principal) unless segments.length > 3 || target.include?(nil)
        answered || no_route(method, path)
      end

      # The answer for a collection, an item or a route below an item. Nil when there is no route.
      def answer_route(env, method, target, principal)
        case target.length
        when 1 then collection_route(env, method, target[0], principal)
        when 2 then item_route(env, method, target, principal)
        when 3 then nested_route(env, method, target, principal)
        end
      end

      # The id of a path, or nil when it is empty or its escapes are not UTF-8. The bytes of a
      # request have no encoding, so the text gets one.
      def item_id(segments)
        id = Rack::Utils.unescape_path(segments[1].to_s).dup.force_encoding(Encoding::UTF_8)
        id unless id.empty? || !id.valid_encoding?
      end

      def no_route(method, path) = problem("not-found", "No route for #{method} #{Protocol::API_BASE}#{path}.")

      def nested_route(env, method, target, principal)
        type, id, name = target
        case [method, type, name]
        when %w[POST turn stop] then stop(id, principal)
        when %w[POST attachment content] then upload(env, id, principal)
        when %w[GET attachment content] then download(id, principal)
        else related(type, id, name, principal) if method == "GET" && Schema.relationships(type).key?(name)
        end
      end

      def collection_route(env, method, type, principal)
        case method
        when "GET" then list(env, type, principal)
        when "POST" then create(env, type, principal)
        end
      end

      def item_route(env, method, target, principal)
        type, id = target
        case method
        when "GET" then show(type, id, principal)
        when "PATCH" then update(env, type, id, principal)
        when "DELETE" then destroy(type, id, principal)
        end
      end

      def allowed?(principal, action, type, id = nil)
        resource = { "type" => type }
        resource["id"] = id unless id.nil?
        @authorize.call(principal, action, resource) ? true : false
      end

      def forbidden = problem("forbidden", "The authorize hook refuses the request.")

      def whoami(principal) = answer(200, { "data" => { "type" => "principal", "id" => Principal.id(principal) } })

      def stop(id, principal)
        return forbidden unless allowed?(principal, "update", "turn", id)

        answer(200, { "data" => present(@runtime.stop(id)) })
      end

      # Keeps the bytes of an attachment (ADR 0135). A second upload is 409, a file above the
      # limit is 422.
      def upload(env, id, principal)
        return forbidden unless allowed?(principal, "update", "attachment", id)

        @resources.find("attachment", id)
        return problem("conflict", "The attachment #{id} has its content.") if @contents.get(id)

        input = env["rack.input"]
        bytes = input ? input.read(@max_upload_bytes + 1).to_s : ""
        if bytes.bytesize > @max_upload_bytes
          return problem("invalid", "The file is larger than #{@max_upload_bytes} bytes.")
        end

        answer(200, { "data" => present(keep_content(id, bytes)) })
      end

      # Keeps the bytes of an attachment, and gives the attachment. No bytes stay when the
      # attachment was deleted during the upload.
      def keep_content(id, bytes)
        @contents.put(id, bytes)
        url = "#{Resources.path('attachment', id)}/content"
        @resources.patch("attachment", id, { "size" => bytes.bytesize, "url" => url })
      rescue StandardError
        delete_content(id) if @resources.get("attachment", id).nil?
        raise
      end

      def download(id, principal)
        return forbidden unless allowed?(principal, "read", "attachment", id)

        attachment = @resources.find("attachment", id)
        bytes = @contents.get(id)
        return problem("not-found", "The attachment #{id} has no content.") if bytes.nil?

        [200, { "content-type" => attachment["attributes"]["mediaType"] }, [bytes]]
      end

      def list(env, type, principal)
        return forbidden unless allowed?(principal, "list", type)

        query = query_of(env)
        return problem("bad-request", "The query is not valid.") if query.nil?

        filter = query.each_with_object({}) do |(key, value), out|
          match = /\Afilter\[([\w-]+)\]\z/.match(key)
          out[match[1]] = value if match
        end
        size = query["page[size]"]
        unless page_size?(size)
          return problem("bad-request", "page[size] must be a whole number from 1 to #{MAX_PAGE_SIZE}.",
                         { "parameter" => "page[size]" })
        end

        records, cursor = @resources.page(type, filter, after: query["page[after]"], limit: size&.to_i)
        page_answer(type, records, cursor, filter.transform_keys { |name| "filter[#{name}]" }.merge("page[size]" => size))
      end

      # True for no size, and for a whole number in the limits.
      def page_size?(size) = size.nil? || (/\A\d+\z/.match?(size) && (1..MAX_PAGE_SIZE).cover?(size.to_i))

      # The parameters of the query, the last value of each. Nil when an escape is not valid.
      def query_of(env)
        query = Rack::Utils.parse_query(env["QUERY_STRING"].to_s).transform_values { |value| Array(value).last }
        query if query.to_a.flatten.compact.all?(&:valid_encoding?)
      rescue ArgumentError
        nil
      end

      # The answer of a list: the records, and the link to the next page when there is a cursor.
      def page_answer(type, records, cursor, params)
        body = { "data" => records.map { |record| present(record) } }
        if cursor
          query = Rack::Utils.build_query(params.merge("page[after]" => cursor))
          body["links"] = { "next" => "#{Resources.path(type)}?#{query}" }
        end
        answer(200, body)
      end

      def create(env, type, principal)
        return forbidden unless allowed?(principal, "create", type)

        body = read_body(env)
        return problem("bad-request", "The body is not JSON.") if body == :invalid

        record = create_record(type, body, principal)
        answer(201, { "data" => present(record) }, Protocol::MEDIA_TYPE,
               "location" => Resources.path(type, record["id"]))
      end

      def show(type, id, principal)
        return forbidden unless allowed?(principal, "read", type, id)

        answer(200, { "data" => present(@resources.find(type, id)) })
      end

      def update(env, type, id, principal)
        return forbidden unless allowed?(principal, "update", type, id)

        body = read_body(env)
        return problem("bad-request", "The body is not JSON.") if body == :invalid

        answer(200, { "data" => present(update_record(type, id, body)) })
      end

      def destroy(type, id, principal)
        return forbidden unless allowed?(principal, "delete", type, id)

        return problem("not-found", "No #{type} has the id #{id}.") unless delete_record(type, id)

        [204, {}, []]
      end

      # The rules of each type (ADR 0027).
      def create_record(type, body, principal)
        case type
        when "turn" then create_turn(body, principal)
        when "message" then create_message(body, principal)
        when "tool-call", "approval"
          raise ResourceError.new("invalid", "Only the server makes a #{type}.", "/data/type")
        else @resources.create(type, body)
        end
      end

      def update_record(type, id, body)
        case type
        when "turn" then raise ResourceError.new("invalid", "A turn does not change.", "/data/attributes")
        when "message"
          raise ResourceError.new("invalid", "A message does not change. Edit makes a new turn.", "/data/attributes")
        when "tool-call" then raise ResourceError.new("invalid", "Only the server makes a tool-call.", "/data/type")
        when "approval" then answer_approval(id, body)
        when "session" then update_session(id, body)
        else @resources.update(type, id, body)
        end
      end

      def update_session(id, body)
        @resources.lock.synchronize do
          session = @resources.find("session", id)["attributes"]
          mode = attributes_of(body)["mode"]
          if mode && mode != session["mode"] && session["state"] != "idle"
            raise ResourceError.new("invalid", "The mode can change only when the session is idle.", "/data/attributes/mode")
          end

          @resources.update("session", id, body)
        end
      end

      def create_turn(body, principal)
        session_id = needed_id(body, "turn", "session")
        attributes = attributes_of(body)
        session = @resources.get("session", session_id)
        check_turn_allowed(session, session_id, attributes, principal)

        turn = @resources.create("turn", body)
        return finish_user_turn(turn) if turn["attributes"]["author"] == "user"

        run_agent_turn(turn, session_id)
      end

      def check_turn_allowed(session, session_id, attributes, principal)
        check_not_busy(session)
        check_turn_author(attributes, principal)
        check_turn_budget(session, session_id, attributes)
      end

      def check_not_busy(session)
        return unless session && @runtime.busy?(session)

        raise ResourceError.new("session-busy", "An agent turn of the session #{session['id']} runs.")
      end

      def check_turn_budget(session, session_id, attributes)
        return unless session && attributes["author"] == "agent"

        budget = @runtime.budget_of(session)
        return unless budget && Runtime.spent?(budget)

        raise ResourceError.new("budget-exceeded", "The budget of the session #{session_id} is spent.")
      end

      def check_turn_author(attributes, principal)
        author_id = attributes["authorId"]
        if attributes["author"] == "user" && author_id != Principal.id(principal)
          raise ResourceError.new("invalid", "The authorId of a user turn is the id of the user.",
                                  "/data/attributes/authorId")
        end
        return unless attributes["author"] == "agent" && author_id.is_a?(String) && @resources.get("agent", author_id).nil?

        raise ResourceError.new("invalid", "No agent has the id #{author_id}.", "/data/attributes/authorId")
      end

      def finish_user_turn(turn)
        now = @resources.now
        @resources.patch("turn", turn["id"], { "state" => "done", "startedAt" => now, "endedAt" => now })
      end

      def run_agent_turn(turn, session_id)
        return start_turn(turn, session_id) if @run_turn
        return start_loop(turn, session_id) if @runtime.runs_agents?

        @bridge&.emit(session_id, { "type" => "machine", "machine" => "turn", "id" => turn["id"], "event" => "fail",
                                    "args" => [NO_RUNNER] })
        @resources.patch("turn", turn["id"], { "state" => "error", "endedAt" => @resources.now })
      end

      # Starts the built-in loop. Another turn can have the session since the check of the request.
      def start_loop(turn, session_id)
        @runtime.start(turn, session_id, agents_of(turn))
      rescue Machines::InvalidTransition
        @resources.delete("turn", turn["id"])
        check_not_busy(@resources.find("session", session_id))
        raise ResourceError.new("conflict", "The session is not ready for an agent turn.")
      end

      # The agents of a turn: the relationship `agents`, or the author.
      def agents_of(turn)
        ids = Array(turn.dig("relationships", "agents", "data")).map { |identifier| identifier["id"] }
        ids.empty? ? [turn["attributes"]["authorId"]] : ids
      end

      # Calls the run_turn hook in an `invoke_agent` span. The span ends when the hook returns, so
      # a hook that runs the turn in the background ends the span early.
      def start_turn(turn, session_id)
        agent_id = turn["attributes"]["authorId"]
        agent = @resources.get("agent", agent_id)
        name = agent ? agent["attributes"]["name"] : agent_id
        model = agent && agent["attributes"]["model"]
        attributes = { Telemetry::OPERATION_NAME => Telemetry::INVOKE_AGENT, Telemetry::AGENT_NAME => name,
                       Telemetry::AGENT_ID => agent_id, Telemetry::CONVERSATION_ID => session_id }
        attributes[Telemetry::REQUEST_MODEL] = model unless model.nil?
        attributes[Telemetry::TURN_ID] = turn["id"]
        Telemetry.span(@tracer, "#{Telemetry::INVOKE_AGENT} #{name}", :internal, attributes) do |span|
          @run_turn.call(turn, session_id)
          @resources.find("turn", turn["id"]).tap do |found|
            span.set_attribute(Telemetry::TURN_STATE, found["attributes"]["state"])
          end
        end
      end

      def create_message(body, principal)
        turn = @resources.get("turn", needed_id(body, "message", "turn"))
        unless turn && turn["attributes"]["author"] == "user" && turn["attributes"]["authorId"] == Principal.id(principal)
          raise ResourceError.new("invalid", "A client adds a message only to its own user turn.",
                                  "/data/relationships/turn")
        end
        unless attributes_of(body)["role"] == "user"
          raise ResourceError.new("invalid", "A client adds only user messages.", "/data/attributes/role")
        end

        @resources.create("message", body)
      end

      def answer_approval(id, body)
        @resources.find("approval", id)
        data = Schema.check_write("approval", body)
        raise ResourceError.new("conflict", "The id must be #{id}.", "/data/id") if data.key?("id") && data["id"] != id
        answer = (data["attributes"] || {})["answer"]
        answered = keep_answer(id, answer)
        approved = [true, "approve", "approved"].include?(answer)
        tell_answer(answered, approved)
        resume(answered, approved)
        answered
      end

      # Calls the hook of the host. The run must get the answer also when the hook fails.
      def tell_answer(approval, approved)
        @on_answer&.call(approval, approved)
      rescue StandardError => e
        @on_error&.call(e)
      end

      # Only one of two answers at the same time can pass.
      def keep_answer(id, answer)
        @resources.lock.synchronize do
          unless @resources.find("approval", id)["attributes"]["state"] == "pending"
            raise ResourceError.new("invalid", "The approval has an answer.", "/data/attributes/answer")
          end

          @resources.patch("approval", id, { "answer" => answer, "state" => "answered" })
        end
      end

      # Sends `tool.resume` for the tool call of an approval, and wakes the call (ADR 0130).
      def resume(approval, approved)
        call_id = approval.dig("relationships", "toolCall", "data", "id")
        turn_id = approval.dig("relationships", "turn", "data", "id")
        turn = turn_id && @resources.get("turn", turn_id)
        session_id = turn&.dig("relationships", "session", "data", "id")
        if call_id && session_id
          event = { "type" => "tool.resume", "toolCall" => call_id, "turn" => turn_id, "approval" => approval["id"],
                    "approved" => approved }
          event["reason"] = "The user denied the tool call." unless approved
          @bridge&.emit(session_id, event)
        end
        @runtime.resume(approval, approved) unless @run_turn
      end

      def delete_record(type, id)
        case type
        when "session" then delete_session(id)
        when "attachment" then delete_attachment(id)
        else @resources.delete(type, id)
        end
      end

      # Deletes an attachment and its bytes.
      def delete_attachment(id)
        return false if @resources.get("attachment", id).nil?

        delete_content(id) # Before the record: when it fails, the client can try again.
        deleted = @resources.delete("attachment", id)
        delete_content(id) # An upload can add the bytes until the record is gone.
        deleted
      end

      # Deletes the bytes of an attachment. A store can raise for an id that has no bytes.
      def delete_content(id)
        @contents.delete(id)
      rescue StandardError
        raise unless @contents.get(id).nil?
      end

      # Deletes a turn with its messages, tool calls and approvals. The lock lets the run that
      # stops add no message between the deletes.
      def delete_turn(id)
        @resources.lock.synchronize do
          %w[message tool-call approval].each do |type|
            @resources.list(type, { "turn" => id }).each { |record| @resources.delete(type, record["id"]) }
          end
          @resources.delete("turn", id)
        end
      end

      # Stops the turns of a session, and deletes it with its turns, messages, tool calls,
      # approvals and attachments.
      def delete_session(id)
        return false if @resources.get("session", id).nil?

        delete_parts(id)
        deleted = @resources.delete("session", id)
        delete_parts(id) # A request can add a turn or an attachment until the session is gone.
        deleted
      end

      # Deletes the attachments and the turns of a session.
      def delete_parts(session_id)
        @resources.list("attachment", { "session" => session_id }).each do |attachment|
          delete_attachment(attachment["id"])
        end
        # A run makes the turns of its next agents until it stops, so the list can be old.
        until (turns = @resources.list("turn", { "session" => session_id })).empty?
          turns.each do |turn|
            stop_turn(turn["id"])
            delete_turn(turn["id"])
          end
        end
      end

      # Stops a turn. Another request can delete the turn at the same time.
      def stop_turn(id)
        @runtime.stop(id)
      rescue ResourceError => e
        raise unless e.code == "not-found"
      end

      def attributes_of(body)
        data = body.is_a?(Hash) ? body["data"] : nil
        data.is_a?(Hash) && data["attributes"].is_a?(Hash) ? data["attributes"] : {}
      end

      # The id of a relationship that a new resource must have.
      def needed_id(body, type, name)
        related_id(body, name) ||
          raise(ResourceError.new("invalid", "A #{type} needs a #{name}.", "/data/relationships/#{name}"))
      end

      # The id of a to-one relationship of a JSON:API body, or nil.
      def related_id(body, name)
        data = body.is_a?(Hash) ? body["data"] : nil
        relationship = data.is_a?(Hash) && data["relationships"].is_a?(Hash) ? data["relationships"][name] : nil
        identifier = relationship.is_a?(Hash) ? relationship["data"] : nil
        identifier.is_a?(Hash) && identifier["id"].is_a?(String) ? identifier["id"] : nil
      end

      # A resource object for an answer: the record, its self link, and the related link of each
      # relationship (ADR 0106). In links mode, WarpDrive needs the related link.
      def present(record)
        self_path = Resources.path(record["type"], record["id"])
        out = record.merge("links" => { "self" => self_path })
        return out unless record["relationships"]

        out.merge("relationships" => record["relationships"].to_h do |name, value|
          [name, value.merge("links" => { "related" => "#{self_path}/#{name}" })]
        end)
      end

      # The related resources of a relationship (ADR 0106): the target of `links.related`.
      def related(type, id, name, principal)
        return forbidden unless allowed?(principal, "read", type, id)

        definition = Schema.relationships(type)[name]
        identifiers = related_identifiers(@resources.find(type, id), name, definition)
        return forbidden unless identifiers.all? { |item| allowed?(principal, "read", item["type"], item["id"]) }

        records = identifiers.filter_map { |item| @resources.get(item["type"], item["id"]) }.map { |record| present(record) }
        answer(200, { "data" => definition["many"] ? records : records.first })
      end

      # The identifiers of a relationship of a record. A read-only to-many (`turn.messages`) is not
      # in the record: its resources name the owner.
      def related_identifiers(record, name, definition)
        stored = record.dig("relationships", name)
        if stored.nil? && definition["many"] && definition["read_only"]
          owned = @resources.list(definition["type"], { record["type"] => record["id"] })
          return owned.map { |item| { "type" => item["type"], "id" => item["id"] } }
        end

        data = stored && stored["data"]
        Array(data.is_a?(Hash) ? [data] : data)
      end

      def read_body(env)
        input = env["rack.input"]
        text = (input ? input.read.to_s : "").dup.force_encoding(Encoding::UTF_8)
        text.valid_encoding? ? JSON.parse(text) : :invalid
      rescue JSON::ParserError
        :invalid
      end

      def bearer(header)
        match = /\ABearer\s+(\S+)\s*\z/i.match(header.to_s)
        match && match[1]
      end

      def answer(status, body, type = Protocol::MEDIA_TYPE, headers = {})
        [status, { "content-type" => type }.merge(headers), [JSON.generate(body)]]
      end

      def problem(code, detail = nil, source = nil, headers = {})
        answer(Protocol::ERROR_CODES.fetch(code), Protocol.error_document(code, detail, source), Protocol::MEDIA_TYPE, headers)
      end
    end
  end
end

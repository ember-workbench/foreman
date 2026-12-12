# foreman-harness

The Ruby core of [Foreman](https://ember-workbench.dev/foreman/): the protocol, the JSON:API
resources and their checks, a Rack app for the HTTP API, and the bridge to Dovetail. Install
it with `bundle add foreman-harness`. For Rails, use `foreman-rails`.

```ruby
require "foreman/harness"

resources = Foreman::Harness::Resources.new # a MemoryStore, or `store:` with your store
api = Foreman::Harness::Api.new(
  resources: resources,
  authenticate: ->(token) { User.find_by(api_token: token) }, # the principal, or nil
  authorize: ->(principal, action, resource) { true }         # list read create update delete
)

# config.ru
map("/foreman") { run api }
```

| Part                                   |                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `Foreman::Harness::Protocol`           | The version negotiation and the error documents.                            |
| `Foreman::Harness::Events.parse_event` | The trust boundary of the session events.                                   |
| `Foreman::Harness::Schema`             | The checks of the bodies and the attributes (`data/schemas.json`).          |
| `Foreman::Harness::Resources`          | The resource service, with the rules of the registry.                       |
| `Foreman::Harness::Api`                | The Rack app of the HTTP API, with the same rules as the Node server.       |
| `Foreman::Harness::RateLimiter`        | Token buckets for each user, each API key and the registry writes.          |
| `Foreman::Harness::Bridge`             | The session rooms on a `Dovetail::Server` (ADR 0026).                       |
| `Foreman::Harness::Machines`           | The session, turn and tool-call machines (ADR 0130).                        |
| `Foreman::Harness::Runtime`            | The built-in agent loop, stop, approvals and budgets (ADR 0130).            |
| `Foreman::Harness::AnthropicProvider`  | The Anthropic Messages API over HTTP. `OpenAIProvider`: Chat Completions.   |
| `Foreman::Harness::Vault`              | Secrets with AES-256-GCM, in the format of the Node vault (ADR 0131).       |
| `Foreman::Harness::Webhooks`, `Hooks`  | Signed webhook calls with an allow list, and the registry hooks (ADR 0131). |

The other hooks of `Api`: `run_turn(turn, session_id)` replaces the loop of `runtime:` (with
neither, an agent turn fails), `on_answer(approval, approved)` and `on_error(error)`. `contents:`
keeps the bytes of the attachments (ADR 0135). A list takes `page[size]` and `page[after]` and
gives `links.next` (ADR 0132).

## OpenTelemetry

Give `tracer:` to `Api.new` (ADR 0065). The tracer has the shape of the OpenTelemetry API:
`in_span(name, attributes:, kind:) { |span| ... }`. `OpenTelemetry.tracer_provider.tracer(
"foreman-harness")` of the `opentelemetry-api` gem is one, but the gem does not depend on it.
With no tracer, the API makes no span.

- `<method> <route>` (kind `:server`), for each request, as `GET /foreman/sessions/{id}`:
  `http.request.method`, `http.route`, `url.path`, `http.response.status_code`,
  `foreman.resource.type`, and `error.type` for a 5xx answer.
- `chat <model>` (kind `:client`) for each model call of the built-in loop, with the usage, and
  `execute_tool <tool>` (kind `:internal`) for each tool run. The tests use the real
  `opentelemetry-sdk` gem with an exporter in memory (ADR 0134).
- `invoke_agent <agent>` (kind `:internal`), for each agent turn of the loop and each call of the `run_turn` hook:
  `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.agent.id`, `gen_ai.conversation.id`,
  `gen_ai.request.model`, `foreman.turn.id`, and `foreman.turn.state` after the hook. An
  error of the hook puts its class in `error.type`. The span ends when the hook returns: a hook
  that runs the turn in the background makes its own spans for the model and the tools, with
  the same attribute names as the Node server.

## Dovetail

The gem installs `dovetail` 1.0 from RubyGems.org (ADR 0050).

```ruby
bridge = Foreman::Harness::Bridge.new(resources: resources, authorize: authorize)
server = Dovetail::Server.new(authenticate: authenticate, **bridge.dovetail_hooks)
bridge.server = server
bridge.track(resources) # the changed session resources go to the room of their session
bridge.emit(session_id, { "type" => "token.delta", "turn" => "t1", "message" => "m1", "text" => "Hi" })
```

## Tests

```bash
cd ruby/foreman-harness
bundle install
bundle exec ruby -Ilib -Itest -e 'Dir.glob(%w[test/**/*_test.rb]).sort.each { |f| require_relative f }'
```

## The copy of the schemas

`data/schemas.json` is a copy of the schemas of `packages/protocol/json`. A test fails when it
is old. To copy it again, from the root of the repository:

```bash
ruby -rjson -e 'out = JSON.parse(File.read(ARGV[0])); api = JSON.parse(File.read("packages/protocol/json/openapi.json"))
  out["schemas"] = api["components"]["schemas"]; out["livery"] = JSON.parse(File.read("packages/protocol/json/livery.schema.json"))
  File.write(ARGV[0], "#{JSON.pretty_generate(out)}\n")' ruby/foreman-harness/data/schemas.json
cp ruby/foreman-harness/data/schemas.json python/foreman-fastapi/foreman_fastapi/schemas.json
pnpm prettier --write ruby/foreman-harness/data/schemas.json python/foreman-fastapi/foreman_fastapi/schemas.json
```

# foreman-rails

The Rails engine of [Foreman](https://ember-workbench.dev/foreman/): the JSON:API of the protocol on
ActiveRecord, the session events over ActionCable through Dovetail, and a Pundit-style policy
hook. Install it with `bundle add foreman-rails`. It uses `foreman-harness` for the rules of the API.

```ruby
# config/initializers/foreman.rb
Foreman::Rails.configure do |config|
  config.authenticate = ->(token) { User.find_by(api_token: token) } # the principal, or nil
  config.policy = ForemanPolicy
end

# app/policies/foreman_policy.rb
class ForemanPolicy < Foreman::Rails::Policy
  def destroy? = principal.admin?
end

# config/routes.rb
mount Foreman::Rails::Engine => "/foreman"
mount ActionCable.server => "/cable" # Dovetail::Channel of dovetail-rails
```

Then copy the migrations and run them:

```bash
bin/rails foreman:install:migrations
bin/rails db:migrate
```

There are two migrations: `CreateForemanRecords` (the `foreman_records` table, one JSON row for
each resource) and `CreateForemanLinks` (the `foreman_links` table, one row for each related
id, so that a list filters in SQL). An app that installed the migrations before
`CreateForemanLinks` must run `bin/rails foreman:install:migrations` again (ADR 0132).

## Lists and pages

A list (`GET /foreman/<type>s`) takes the `filter[<relationship>]=<id>` parameters, and the page
parameters of ADR 0132:

- `page[size]`: 1 to 1000. Another value gets 400 `bad-request` with the source
  `{ "parameter": "page[size]" }`.
- `page[after]`: the cursor of the page before. When more records exist, the answer has
  `links.next`, with the filters and the page parameters.

A list with no page parameters has each resource.

## The options

| Option                  |                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `authenticate`          | The principal of a bearer token, or nil. Required.                                                                                         |
| `policy`                | A policy class (`index?`, `show?`, `create?`, `update?`, `destroy?`, `join?`, `write?`), or a callable that gives the class of a resource. |
| `authorize`             | Or a plain hook: `authorize(principal, action, resource)`.                                                                                 |
| `rate_limiter`          | A `Foreman::Harness::RateLimiter`.                                                                                                         |
| `run_turn`              | `run_turn(turn, session_id)` replaces the built-in agent loop (ADR 0130).                                                                  |
| `provider_for`          | `provider_for(agent, provider)` gives the provider of the built-in loop. With none and no `vault`, an agent turn fails.                    |
| `vault`                 | A `Foreman::Harness::Vault`. With no `provider_for`, the `provider` resource and its `credentialRef` choose the provider.                  |
| `tools`                 | `{ name => callable(arguments) }` for the tools with `execution: server`.                                                                  |
| `webhooks`              | A `Foreman::Harness::Webhooks` (allow list, signature) for the webhook tools and the hooks of the registry.                                |
| `prices`                | `{ model => { "input", "output", "cacheRead", "cacheWrite" } }` in USD for each million tokens, for the cost totals.                       |
| `spawn`                 | Runs a turn in the background. Default: a thread in the Rails executor.                                                                    |
| `contents`              | The store of the attachment bytes (`get`, `put`, `delete`). Default: memory, for one process (ADR 0135).                                   |
| `on_answer`, `on_error` | `on_answer(approval, approved)` and `on_error(error)`.                                                                                     |
| `store`                 | Another record store. Default: the ActiveRecord store.                                                                                     |
| `install_dovetail`      | False to keep the Dovetail hooks of the host. Default: true.                                                                               |
| `tracer`                | An OpenTelemetry tracer, as `OpenTelemetry.tracer_provider.tracer("foreman-rails")`. See the spans in the README of `foreman-harness`.     |

## Dovetail

The session rooms (`session:<id>`) go through the Dovetail server of `dovetail-rails`. After
the app starts, the engine gives the session rooms to `Foreman::Rails.bridge`. The other
rooms keep the hooks of the host. `Foreman::Rails.bridge.emit(session_id, event)` sends an
event to a session. The gem installs `dovetail-rails` 1.0 from RubyGems.org (ADR 0050).

## Tests

```bash
cd ruby/foreman-rails
bundle install
bundle exec ruby -Ilib -Itest -e 'Dir.glob(%w[test/**/*_test.rb]).sort.each { |f| require_relative f }'
bundle exec ruby -Ilib -I../../packages/conformance/ruby/lib -Itest conformance/conformance_test.rb
```

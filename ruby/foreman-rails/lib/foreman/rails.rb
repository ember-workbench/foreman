# frozen_string_literal: true

require "foreman/harness"
require "rails"
require "active_record"
require "action_cable"
require "dovetail/rails"
require_relative "rails/configuration"
require_relative "rails/policy"
require_relative "rails/active_record_store"
require_relative "rails/engine"

module Foreman
  # The Rails engine of Foreman: the JSON:API of docs/protocol.md on ActiveRecord, the session
  # events over ActionCable through Dovetail, and a Pundit-style policy hook.
  #
  #   # config/initializers/foreman.rb
  #   Foreman::Rails.configure do |config|
  #     config.authenticate = ->(token) { User.find_by(api_token: token) }
  #     config.policy = ForemanPolicy
  #   end
  #
  #   # config/routes.rb
  #   mount Foreman::Rails::Engine => "/foreman"
  #   mount ActionCable.server => "/cable"   # the Dovetail::Channel of dovetail-rails
  module Rails
    autoload :Record, "foreman/rails/record"
    autoload :Link, "foreman/rails/link"

    class << self
      def config = @config ||= Configuration.new

      # Sets the hooks. Call it before the first request.
      def configure
        raise "Foreman::Rails: the API already started; configure it in an initializer" if @api

        yield config
      end

      # The resource service on the store of the configuration (default: ActiveRecord).
      def resources
        @resources ||= Harness::Resources.new(store: config.store || ActiveRecordStore.new, **config.resource_options)
      end

      # The bridge to Dovetail. It sends the changed resources of each session to its room.
      def bridge
        @bridge ||= Harness::Bridge.new(resources: resources, authorize: authorize, server: -> { Dovetail::Rails.server },
                                        **@fallbacks.to_h).tap do |bridge|
          bridge.track(resources)
          if config.webhooks
            Harness::Hooks.new(resources: resources, webhooks: config.webhooks, on_error: config.on_error).attach(bridge)
          end
        end
      end

      # The Rack app of the HTTP API. The engine sends each request to it.
      def api
        @api ||= begin
          raise "Foreman::Rails: set config.authenticate in Foreman::Rails.configure" if config.authenticate.nil?

          Harness::Api.new(resources: resources, authenticate: config.authenticate, authorize: authorize,
                           rate_limiter: config.rate_limiter || Harness::RateLimiter.new, run_turn: config.run_turn,
                           on_answer: config.on_answer, on_error: config.on_error, bridge: bridge,
                           tracer: config.tracer, runtime: runtime,
                           contents: config.contents || Harness::MemoryContents.new)
        end
      end

      # The built-in agent loop (ADR 0130). Each turn runs in a thread in the Rails executor.
      def runtime
        @runtime ||= Harness::Runtime.new(
          resources: resources, bridge: bridge, tools: config.tools || {},
          provider_for: config.provider_for || (config.vault && Harness::HttpProvider.provider_for(config.vault)),
          webhooks: config.webhooks, tracer: config.tracer, prices: config.prices || {},
          spawn: config.spawn || ->(&work) { Thread.new { ::Rails.application.executor.wrap(&work) } }
        )
      end

      # The authorize hook: `config.authorize`, the policy of `config.policy`, or allow each one.
      def authorize
        return config.authorize if config.authorize
        return PolicyAuthorize.new(config.policy) if config.policy

        ->(*) { true }
      end

      # Gives the session rooms of the Dovetail server of dovetail-rails to the bridge. The other
      # rooms keep the hooks of the host. Dovetail uses the `authenticate` hook of Foreman when
      # the host has none. The engine calls it after the app starts.
      def install_dovetail
        return if @dovetail_installed

        dovetail = Dovetail::Rails.config
        @fallbacks = { fallback_authorize: dovetail.authorize || ->(*) { true },
                       fallback_write: dovetail.handle_write || ->(_) { { ok: true } } }
        @bridge = nil
        hooks = bridge.dovetail_hooks
        dovetail.authenticate ||= config.authenticate
        dovetail.authorize = hooks[:authorize]
        dovetail.handle_write = hooks[:handle_write]
        @dovetail_installed = true
      end

      # Forgets the configuration, the API and the bridge. For tests.
      def reset!
        @runtime&.shutdown
        @config = @resources = @bridge = @api = @fallbacks = @runtime = nil
        @dovetail_installed = false
      end
    end
  end
end

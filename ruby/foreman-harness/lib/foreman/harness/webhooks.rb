# frozen_string_literal: true

require "ipaddr"
require "json"
require "net/http"
require "socket"
require "openssl"
require "uri"

module Foreman
  module Harness
    class WebhookError < StandardError; end

    # Signed webhook calls (ADR 0009, ADR 0029): for the tools with `execution: webhook` and for
    # the hooks. A call is a POST of JSON with `Foreman-Signature: t=<unix>,v1=<hex HMAC-SHA256
    # of "<t>.<body>">`. Against SSRF, the client calls only a host on the allow list (a name, or
    # `*.` and a domain), only `https:` unless `allow_http`, never a URL with a user name or a
    # password, and never follows a redirect. An answer must be 2xx JSON of 1 MiB or less. A host
    # that resolves to a private, loopback or link-local address is refused, unless
    # `allow_private` (ADR 0108). The rules of @foreman-ts/server.
    class Webhooks
      SIGNATURE_HEADER = "foreman-signature"
      MAX_RESPONSE_BYTES = 1024 * 1024
      # The address ranges that a webhook never calls (ADR 0108). The same list in each language.
      PRIVATE_RANGES = %w[0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16
                          ::/128 ::1/128 fc00::/7 fe80::/10].map { |range| IPAddr.new(range) }.freeze

      # The default resolver: the addresses of a host name, or [] when it does not resolve.
      def self.resolve(host)
        Addrinfo.getaddrinfo(host, nil, nil, :STREAM).map(&:ip_address).uniq
      rescue SocketError
        []
      end

      def self.ip_literal?(host)
        IPAddr.new(host.to_s.delete("[]"))
        true
      rescue IPAddr::InvalidAddressError
        false
      end

      # True when the address is in a private, loopback, link-local or unspecified range. An
      # IPv4-mapped IPv6 address counts as its IPv4 address.
      def self.private_address?(text)
        address = IPAddr.new(text.to_s.delete("[]").sub(/%.*\z/, ""))
        address = address.native if address.ipv6? && address.ipv4_mapped?
        PRIVATE_RANGES.any? { |range| range.family == address.family && range.include?(address) }
      rescue IPAddr::InvalidAddressError
        false
      end

      # The default transport: `call(url, headers, body)` gives [status, body text]. Net::HTTP
      # does not follow redirects. It stops reading after `limit` + 1 bytes.
      def self.http(timeout: 10, limit: MAX_RESPONSE_BYTES)
        lambda do |url, headers, body|
          uri = URI(url)
          Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: timeout,
                                              read_timeout: timeout) do |http|
            request = Net::HTTP::Post.new(uri, headers)
            request.body = body
            http.request(request) { |response| return [response.code.to_i, read_limited(response, limit)] }
          end
        rescue StandardError => e
          raise WebhookError, "The webhook call failed: #{e.message}"
        end
      end

      # The body of a response, up to `limit` + 1 bytes.
      def self.read_limited(response, limit)
        text = +""
        response.read_body do |chunk|
          text << chunk
          break if text.bytesize > limit
        end
        text
      end
      private_class_method :read_limited

      def self.sign(secret, timestamp, body)
        "t=#{timestamp},v1=#{OpenSSL::HMAC.hexdigest('SHA256', secret, "#{timestamp}.#{body}")}"
      end

      # True when `header` is a signature of `body` with `secret`, made no more than `tolerance`
      # seconds from `now`. A receiver of a webhook uses it.
      def self.verify(secret, header, body, now: Time.now.to_i, tolerance: 300)
        match = /\At=(\d+),v1=(\h{64})\z/.match(header.to_s)
        return false if match.nil? || (now - match[1].to_i).abs > tolerance

        OpenSSL.fixed_length_secure_compare(sign(secret, match[1].to_i, body), header)
      end

      def self.allowed_host?(host, allow)
        name = host.to_s.downcase
        allow.any? do |entry|
          rule = entry.downcase
          rule.start_with?("*.") ? name.end_with?(rule[1..]) : name == rule
        end
      end

      # `secret` is the HMAC secret (the host can give `vault.resolve("vault:webhook-secret")`).
      # `resolver(host)` gives the addresses of a host (tests give a fake). `allow_private` lets a
      # webhook on a private address through, for local development only.
      def initialize(allow:, secret:, allow_http: false, transport: nil, clock: -> { Time.now.to_i },
                     max_response_bytes: MAX_RESPONSE_BYTES, resolver: Webhooks.method(:resolve), allow_private: false)
        @allow = allow
        @resolver = resolver
        @allow_private = allow_private
        @secret = secret
        @allow_http = allow_http
        @limit = max_response_bytes
        @transport = transport || self.class.http(limit: max_response_bytes)
        @clock = clock
      end

      # Sends a signed POST with the JSON `body`, and gives the JSON answer.
      def call(url, body)
        uri = check(url)
        text = JSON.generate(body)
        headers = { "content-type" => "application/json", "accept" => "application/json",
                    SIGNATURE_HEADER => self.class.sign(@secret, @clock.call, text) }
        status, answer = @transport.call(uri.to_s, headers, text)
        raise WebhookError, "The webhook answered with the status #{status}." unless (200..299).cover?(status)
        raise WebhookError, "The webhook answer is too large: more than #{@limit} bytes." if answer.bytesize > @limit

        JSON.parse(answer)
      rescue JSON::ParserError
        raise WebhookError, "The webhook answer is not JSON."
      end

      private

      def check(url)
        uri = URI.parse(url)
        raise WebhookError, "A webhook URL must use https." unless allowed_scheme?(uri.scheme)
        raise WebhookError, "A webhook URL must not hold a user name or a password." if uri.userinfo
        unless self.class.allowed_host?(uri.host, @allow)
          raise WebhookError, "The host #{uri.host} is not on the webhook allow list."
        end
        check_addresses(uri.hostname) unless @allow_private
        uri
      rescue URI::InvalidURIError
        raise WebhookError, "The webhook URL is not valid: #{url}"
      end

      def allowed_scheme?(scheme) = scheme == "https" || (@allow_http && scheme == "http")

      # shortcut: the check resolves the host, and the transport resolves it again, so a DNS
      # answer that changes between the two (rebinding) is not seen. Pin the address in the
      # connection to close it (ADR 0108).
      def check_addresses(host)
        addresses = self.class.ip_literal?(host) ? [host] : Array(@resolver.call(host))
        raise WebhookError, "The host #{host} does not resolve." if addresses.empty?
        return unless addresses.any? { |address| self.class.private_address?(address) }

        raise WebhookError, "The host #{host} resolves to a private, loopback or link-local address."
      end
    end

    # The hooks of the registry (ADR 0029): each enabled hook that names a session event (its
    # type, `notification.<kind>`, or `*`) gets `{ hook, event }` as a signed POST. `attach`
    # listens to the events of a Bridge. Errors go to `on_error`.
    class Hooks
      def self.matches?(pattern, event)
        pattern == "*" || pattern == event["type"] ||
          (event["type"] == "notification" && pattern == "notification.#{event['kind']}")
      end

      def initialize(resources:, webhooks:, spawn: ->(&work) { Thread.new(&work) }, on_error: nil)
        @resources = resources
        @webhooks = webhooks
        @spawn = spawn
        @on_error = on_error
        @lock = Mutex.new
        @hooks = nil
        # shortcut: the cache is per process; a hook that another process changes shows here only
        # after a change in this process. Upgrade to a shared notice (as the broker) when needed.
        resources.on_change { |change| clear if change[:type] == "hook" }
      end

      def attach(bridge) = bridge.on_event { |event| dispatch(event) }

      def dispatch(event)
        hooks = hooks_for(event)
        return if hooks.empty?

        @spawn.call do
          hooks.each do |hook|
            @webhooks.call(hook["attributes"]["url"], { "hook" => hook["attributes"]["name"], "event" => event })
          rescue StandardError => e
            @on_error&.call(e)
          end
        end
      end

      private

      # The enabled hooks of an event. With an error of the store, `on_error` gets it, and the
      # event goes to no hook.
      def hooks_for(event)
        cached.select do |hook|
          hook["attributes"]["enabled"] && self.class.matches?(hook["attributes"]["event"], event)
        end
      rescue StandardError => e
        @on_error&.call(e)
        []
      end

      # The hook records, listed once and again only after a hook changes (not for each token).
      def cached = @lock.synchronize { @hooks ||= @resources.list("hook") }

      def clear = @lock.synchronize { @hooks = nil }
    end
  end
end

# frozen_string_literal: true

require_relative "test_helper"

class RateLimiterTest < Minitest::Test
  H = Foreman::Harness

  def setup
    @now = 0.0
  end

  def limiter(**) = H::RateLimiter.new(clock: -> { @now }, **)

  def test_a_bucket_gives_its_capacity_then_refuses_with_retry_after
    limits = limiter(per_user: { capacity: 2, refill_per_second: 0.5 })
    user = { "id" => "u1" }
    assert_equal({ ok: true }, limits.check(user, :request))
    assert_equal({ ok: true }, limits.check(user, :request))
    assert_equal({ ok: false, retry_after: 2 }, limits.check(user, :request))
    @now += 2
    assert_equal({ ok: true }, limits.check(user, :request))
  end

  def test_registry_writes_have_their_own_bucket
    limits = limiter(registry_writes: { capacity: 1, refill_per_second: 0.2 })
    user = { "id" => "u1" }
    assert limits.check(user, :registry_write)[:ok]
    assert_equal({ ok: false, retry_after: 5 }, limits.check(user, :registry_write))
    assert limits.check(user, :request)[:ok]
  end

  def test_an_api_key_has_its_own_bucket
    limits = limiter(per_api_key: { capacity: 1, refill_per_second: 1 })
    assert limits.check({ "id" => "u1", "api_key" => "k" }, :request)[:ok]
    refute limits.check({ "id" => "u2", "api_key" => "k" }, :request)[:ok]
  end

  def test_limits_for_gives_other_limits_to_one_principal
    limits = limiter(limits_for: ->(p) { p["id"] == "limited" ? { per_user: { capacity: 0, refill_per_second: 1.0 / 60 } } : {} })
    assert_equal({ ok: false, retry_after: 60 }, limits.check({ "id" => "limited" }, :request))
    assert limits.check({ "id" => "other" }, :request)[:ok]
  end

  def test_an_empty_bucket_with_no_refill_waits_one_day
    limits = limiter(per_user: { capacity: 0, refill_per_second: 0 })
    assert_equal({ ok: false, retry_after: 86_400 }, limits.check({ "id" => "u" }, :request))
  end
end

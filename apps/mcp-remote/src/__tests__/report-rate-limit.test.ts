import { afterEach, describe, expect, it, vi } from 'vitest';
import type IORedis from 'ioredis';

import { createReportLimiter } from '../report-rate-limit';

/**
 * The limiter `report_session` has instead of a role.
 *
 * Its whole job is that the seventh report in a minute does not land, so most of this file is about
 * the ways it could quietly stop doing that: a counter that lives in one process when the server runs
 * on several replicas (the budget multiplies), a Redis outage that turns the limit into a no-op, and
 * a window that never resets (which is not a rate limit, it is a ban).
 *
 * The Redis path is exercised through `fakeRedis` below rather than a live server: what is worth
 * pinning here is the *sharing* — two limiter instances, one counter — and that is exactly the fact a
 * single-process in-memory implementation would pass by accident.
 */

interface FakeRedis {
  /** The counters, so a test can say what the budget is really counted in. */
  counters: Map<string, { count: number; expiresAt: number }>;
}

/**
 * A Redis just real enough: the pipeline the limiter uses, and a TTL it can read.
 *
 * `fail` makes `exec()` reject the way an unreachable server does, which is the degradation path.
 */
function fakeRedis(options: { fail?: boolean } = {}): IORedis & FakeRedis {
  const counters: FakeRedis['counters'] = new Map();
  const windowMs = 60_000;
  return {
    counters,
    multi() {
      let key = '';
      const pipeline = {
        incr(next: string) {
          key = next;
          return pipeline;
        },
        // The real thing sets the window once, with `NX`; the fake's `exec` starts it on the first
        // increment, which is the same behaviour for a fixed window.
        expire() {
          return pipeline;
        },
        async exec() {
          if (options.fail) throw new Error('ECONNREFUSED');
          const now = Date.now();
          const existing = counters.get(key);
          const entry = !existing || existing.expiresAt <= now ? { count: 0, expiresAt: now + windowMs } : existing;
          entry.count += 1;
          counters.set(key, entry);
          return [[null, entry.count]];
        },
      };
      return pipeline;
    },
    async ttl(key: string) {
      const entry = counters.get(key);
      if (!entry) return -2;
      return Math.ceil((entry.expiresAt - Date.now()) / 1_000);
    },
  } as unknown as IORedis & FakeRedis;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The degradation line is asserted where it matters; elsewhere it is noise in the run's output. */
const quiet = (): void => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
};

describe('the report limiter', () => {
  it('allows the budget and refuses the call after it, with a delay the caller can act on', async () => {
    quiet();
    const limit = createReportLimiter(null, 6);
    for (let call = 1; call <= 6; call += 1) {
      const verdict = await limit('token-a');
      expect(verdict.allowed, `call ${call}`).toBe(true);
      // Advertised even while the calls are still allowed: it is the remainder of the window the
      // caller is already spending.
      expect(verdict.retryAfterSeconds).toBeGreaterThan(0);
      expect(verdict.retryAfterSeconds).toBeLessThanOrEqual(60);
    }

    const seventh = await limit('token-a');
    expect(seventh.allowed).toBe(false);
    expect(seventh.retryAfterSeconds).toBeGreaterThan(0);
    expect(seventh.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it('counts per key, so one Agent’s minute is not another’s', async () => {
    quiet();
    const limit = createReportLimiter(null, 1);
    expect((await limit('token-a')).allowed).toBe(true);
    expect((await limit('token-a')).allowed).toBe(false);
    // A second token starts its own window — the key is the credential, never the route.
    expect((await limit('token-b')).allowed).toBe(true);
  });

  it('honours a budget other than the default', async () => {
    quiet();
    const limit = createReportLimiter(null, 2);
    expect((await limit('token')).allowed).toBe(true);
    expect((await limit('token')).allowed).toBe(true);
    expect((await limit('token')).allowed).toBe(false);
  });

  it('shares one counter between replicas when Redis is there', async () => {
    // Two limiter instances over one connection is what a second replica looks like: the budget is the
    // deployment's, not the process's. A per-process counter would allow 12 here and 6 in production
    // per replica — the failure this test exists for.
    const redis = fakeRedis();
    const replicaOne = createReportLimiter(redis, 6);
    const replicaTwo = createReportLimiter(redis, 6);

    for (let call = 1; call <= 4; call += 1) expect((await replicaOne('token')).allowed, `first ${call}`).toBe(true);
    for (let call = 1; call <= 2; call += 1) expect((await replicaTwo('token')).allowed, `second ${call}`).toBe(true);
    expect((await replicaTwo('token')).allowed).toBe(false);

    expect([...redis.counters.values()][0]!.count).toBe(7);
  });

  it('does not fail open when Redis is unreachable', async () => {
    quiet();
    const limit = createReportLimiter(fakeRedis({ fail: true }), 6);

    for (let call = 1; call <= 6; call += 1) expect((await limit('token')).allowed, `call ${call}`).toBe(true);
    // The calls are still counted — in this process, which is weaker than Redis but is a limit. An
    // "unavailable Redis means no limit" reading would make an outage the way to get around it.
    expect((await limit('token')).allowed).toBe(false);
  });

  it('says once that the limit is per-process, not once per call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const limit = createReportLimiter(null, 6);
    for (let call = 0; call < 3; call += 1) await limit('token');

    expect(warn).toHaveBeenCalledTimes(1);
    // The message is for whoever is reading the logs after an incident, so it says what was lost.
    expect(String(warn.mock.calls[0]![0])).toContain('Redis');
  });

  it('resets when the window ends — a limit, not a ban', async () => {
    quiet();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T00:00:00.000Z'));
    const limit = createReportLimiter(null, 1);

    expect((await limit('token')).allowed).toBe(true);
    expect((await limit('token')).allowed).toBe(false);

    vi.setSystemTime(new Date('2026-11-24T00:01:01.000Z'));
    expect((await limit('token')).allowed).toBe(true);
  });
});

import IORedis from 'ioredis';

/**
 * The one abuse control `report_session` has instead of a role.
 *
 * The tool is deliberately open to any authenticated token — its own text says so, and a scope or a
 * role would silence exactly the Agent that hit the wall, which is the Agent whose report matters
 * most. What that leaves is a write anyone can call in a loop, so the loop is what is bounded here:
 * six reports a minute per token, and the seventh is told how long to wait.
 *
 * **Counters live in Redis** because this server is stateless and runs on more than one replica: a
 * `Map` in the process would give each replica its own six, so the budget would multiply by however
 * many are deployed — the one thing a limit must not do. `INCR` + `EXPIRE ... NX` in one pipeline is
 * the same fixed window `apps/api/src/common/rate-limit.ts` uses: the window starts with the first
 * report and later ones do not extend it, so a steady stream cannot hold a bucket open forever.
 *
 * When Redis is unreachable — or answers with an error for the commands this needs — the limit
 * degrades to a per-process counter and stays a limit — weaker than the shared one, but an outage
 * must not be the way around it — and says so once in the log, because a silently weakened limit is a
 * limit nobody checks afterwards.
 */

/**
 * Six per minute, per token.
 *
 * A session reports once at wrap-up; six leaves room for retries, a multi-phase session and a couple
 * of Agents sharing a token, and it still stops a runaway loop well before it fills the queue. The
 * number is part of the refusal a caller reads, so it lives here rather than at the call site.
 */
export const REPORT_LIMIT_PER_MINUTE = 6;

/** The window, in seconds. One minute: "please retry in N seconds" is a sentence a caller can act on. */
const WINDOW_SECONDS = 60;

/** Namespaced, so a limiter sharing a Redis with anything else cannot collide with another counter. */
const KEY_PREFIX = 'rl:agent-report:';

export interface ReportLimitVerdict {
  allowed: boolean;
  /**
   * Seconds until the window ends — always present, so a caller gets an answer to "how long" even
   * when the report was accepted (that is how long the current budget lasts).
   */
  retryAfterSeconds: number;
}

export type ReportLimiter = (key: string) => Promise<ReportLimitVerdict>;

/**
 * A limiter counting one key's reports in a fixed one-minute window.
 *
 * `redis` is `null` when there is no Redis to count in, which is a supported state rather than an
 * error: the local counter takes over and the degradation is logged once.
 */
export function createReportLimiter(redis: IORedis | null, perMinute = REPORT_LIMIT_PER_MINUTE): ReportLimiter {
  /** The fallback, and the same shape the API's own fallback uses: a fixed window per key. */
  const counters = new Map<string, { count: number; resetAt: number }>();
  let degradationLogged = false;

  const noteDegraded = (reason: string) => {
    if (degradationLogged) return;
    degradationLogged = true;
    console.warn(
      `[mcp-remote] report_session rate limit counting per process: Redis is unavailable (${reason}). ` +
        'Each replica now enforces the budget on its own, so the effective limit is per replica until Redis comes back.',
    );
  };

  const countLocally = (bucket: string): ReportLimitVerdict => {
    const now = Date.now();
    const existing = counters.get(bucket);
    const entry = !existing || existing.resetAt <= now ? { count: 0, resetAt: now + WINDOW_SECONDS * 1_000 } : existing;
    entry.count += 1;
    counters.set(bucket, entry);
    return {
      allowed: entry.count <= perMinute,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1_000)),
    };
  };

  return async (key: string) => {
    const bucket = `${KEY_PREFIX}${key}`;
    if (!redis) {
      noteDegraded('no Redis client');
      return countLocally(bucket);
    }

    try {
      const pipeline = redis.multi();
      pipeline.incr(bucket);
      pipeline.expire(bucket, WINDOW_SECONDS, 'NX');
      const results = (await pipeline.exec()) as [Error | null, unknown][] | null;
      // A rejected `exec()` is not the only way this fails. ioredis resolves the promise when a
      // *command* failed, with the Error in that command's own entry, so the shape `[Error, null]` is
      // an outage wearing a successful result's clothes. Reading the number next to it anyway is how a
      // limiter stops limiting: an `INCR` error would read as a count of 1 — allowed, on every call,
      // for as long as the replica stays read-only — and the `catch` below, whose whole job is to
      // degrade to the local counter, would never fire. An `EXPIRE` error is the other half of it: the
      // bucket exists with no TTL, so the count climbs into a window that never ends and the token is
      // refused forever, always told to wait 60 seconds. Both are failures of the Redis path.
      const failed = results?.find(([error]) => error instanceof Error)?.[0];
      if (!results || failed) throw failed instanceof Error ? failed : new Error('the pipeline returned no results');

      const count = Number(results[0]![1]);
      const ttl = Number(await redis.ttl(bucket));
      return {
        allowed: count <= perMinute,
        // A key that exists without a TTL would count forever, so the window is the answer in that case
        // too — the limit is the caller's business, the reset time is ours.
        retryAfterSeconds: ttl > 0 ? ttl : WINDOW_SECONDS,
      };
    } catch (error) {
      // Not fatal, and not silent. The next call tries Redis again, so a restart is picked up without
      // a redeploy; until then this process counts its own budget.
      noteDegraded(error instanceof Error ? error.message : String(error));
      return countLocally(bucket);
    }
  };
}

let connection: IORedis | null = null;
let limiter: ReportLimiter | null = null;

/**
 * The limiter the server uses, with its own connection, created on first use.
 *
 * Not `qa-queue`'s producer: that one is bullmq's, configured for a queue (`maxRetriesPerRequest:
 * null`), which would let a report call sit and wait through a Redis outage instead of answering.
 * This one is on the request path and is configured to give up quickly and count locally.
 *
 * `maxRetriesPerRequest: 1` rather than a disabled offline queue, so the very first report after a
 * cold start waits a few milliseconds for the connection instead of being counted locally and logged
 * as an outage that never happened. A server that cannot reach Redis at all still reports this way.
 */
export function reportLimiter(): ReportLimiter {
  if (!limiter) {
    connection = new IORedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:56379', { maxRetriesPerRequest: 1 });
    connection.on('error', () => {
      /* reported by the call that has to fall back, not by an unhandled 'error' event that would kill us */
    });
    limiter = createReportLimiter(connection);
  }
  return limiter;
}

// A lock per subject, in Upstash Redis through its REST API, so the events for one ticket or PR are
// routed one after the other. Node's own fetch only: the receiver and the end step both use it.
import { randomUUID } from "node:crypto";

/** Upstash's REST endpoint and its token. */
export type Redis = { url: string; token: string };

/** Redis from the environment, under the names the Vercel Marketplace's Upstash Redis sets. */
export function redisFromEnv(env: NodeJS.ProcessEnv = process.env): Redis {
  const url = env.KV_REST_API_URL;
  const token = env.KV_REST_API_TOKEN;
  if (!url) throw new Error("KV_REST_API_URL is not set.");
  if (!token) throw new Error("KV_REST_API_TOKEN is not set.");
  return { url, token };
}

/** Redis didn't answer, or answered with an error: the lock can't be had either way. */
export class RedisError extends Error {}

/** How long one command may take before it counts as failed. */
const TIMEOUT_MS = 10_000;
/** Retries after a request that didn't get through or got a 5xx, as @upstash/redis does by default. */
const RETRIES = 5;
const backoff = (retry: number): number => Math.exp(retry) * 50;

/** Sends one command, trying again after a request that didn't get through or got a 5xx. */
export async function command(redis: Redis, ...words: string[]): Promise<unknown> {
  const what = `Redis ${words[0] ?? ""}`;
  for (let retry = 0; ; retry++) {
    let failure: string;
    try {
      const response = await fetch(redis.url, {
        method: "POST",
        headers: { authorization: `Bearer ${redis.token}`, "content-type": "application/json" },
        body: JSON.stringify(words),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        const answer = (await response.json()) as { result?: unknown; error?: string };
        if (answer.error) throw new RedisError(`${what}: ${answer.error}`);
        return answer.result;
      }
      failure = `${what}: ${String(response.status)} ${await response.text()}`;
      // A 4xx is the request's own fault: trying it again gets the same answer.
      if (response.status < 500) throw new RedisError(failure);
    } catch (error) {
      if (error instanceof RedisError) throw error;
      failure = `${what}: ${String(error)}`;
    }
    if (retry >= RETRIES) throw new RedisError(failure);
    await new Promise((resolve) => setTimeout(resolve, backoff(retry)));
  }
}

/** Scripts that act on KEYS[1] only while `owner`, ARGV[1], holds it: an expired lock taken since stays. */
const IF_OWNER = 'if redis.call("get", KEYS[1]) == ARGV[1] then return ';
const RELEASE = `${IF_OWNER}redis.call("del", KEYS[1]) else return 0 end`;
const RENEW = `${IF_OWNER}redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export class LockTimeout extends Error {}

/** How long a holder keeps the lock unless it renews it: a holder that crashed frees it this fast. */
const HOLD_MS = 30_000;
/** How often a holder renews it, well inside HOLD_MS. */
const RENEW_MS = 10_000;
/** How long an event waits for a lock someone else holds. */
export const WAIT_MS = 60_000;
const POLL_MS = 250;

/** A lock while its work runs: `confirm()` says whether it is still the holder's. */
export type Hold = { confirm: () => Promise<boolean> };

/** The hold of work that runs without a lock, as when Redis is down: nothing to lose. */
export const NO_LOCK: Hold = { confirm: () => Promise.resolve(true) };

/**
 * Runs `work` while holding `key`, renewing it as the work goes on, and releases it after. `work`
 * gets the hold, to confirm before an act that needs the lock. Throws LockTimeout when another
 * holder kept it for all of WAIT_MS, and RedisError, before `work` starts, when Redis fails.
 */
export async function withLock<T>(redis: Redis, key: string, work: (hold: Hold) => Promise<T>): Promise<T> {
  const owner = randomUUID();
  const giveUpAt = Date.now() + WAIT_MS;
  while ((await command(redis, "SET", key, owner, "NX", "PX", String(HOLD_MS))) !== "OK") {
    if (Date.now() >= giveUpAt) throw new LockTimeout(`${key} stayed locked for ${String(WAIT_MS / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  // Renewing is the owner-checked call: 0 means the lock expired and may be someone else's.
  let lost = false;
  const renew = async (): Promise<boolean> => {
    if (!lost && (await command(redis, "EVAL", RENEW, "1", key, owner, String(HOLD_MS))) === 0) {
      lost = true;
      console.error(`${key} is no longer this route's lock.`);
    }
    return !lost;
  };
  // A renewal that fails leaves the lock to expire early: the work goes on, and confirms later.
  const renewal = setInterval(() => {
    renew().catch((error: unknown) => {
      console.error(`Renewing ${key} failed:`, error);
    });
  }, RENEW_MS);
  // Redis failing as the work confirms is the outage the router goes on without the lock for.
  const hold: Hold = { confirm: () => renew().catch(() => !lost) };
  try {
    return await work(hold);
  } finally {
    clearInterval(renewal);
    // A release that fails leaves the lock to expire: the work is done either way.
    await command(redis, "EVAL", RELEASE, "1", key, owner).catch((error: unknown) => {
      console.error(`Releasing ${key} failed:`, error);
    });
  }
}

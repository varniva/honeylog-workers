/**
 * Simple in-memory sliding-window rate limiter.
 *
 * Good enough for a single Node process; swap the store for Redis/Durable
 * Objects when running multi-instance. Keys are usually `userId`, but any
 * string (e.g. IP) works.
 */

interface Window {
  hits: number[];
}

const store = new Map<string, Window>();

export interface RateLimitOptions {
  /** Window size in milliseconds. */
  windowMs?: number;
  /** Maximum hits allowed inside the window. */
  maxHits?: number;
  /** Override for tests. */
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

export function checkRateLimit(
  key: string,
  options: RateLimitOptions = {},
): RateLimitResult {
  const windowMs = options.windowMs ?? 60_000;
  const maxHits = options.maxHits ?? 10;
  const now = options.now ?? Date.now;

  const entry = store.get(key) ?? { hits: [] };
  const cutoff = now() - windowMs;
  entry.hits = entry.hits.filter((t) => t > cutoff);

  const allowed = entry.hits.length < maxHits;
  if (allowed) entry.hits.push(now());
  store.set(key, entry);

  return {
    allowed,
    remaining: Math.max(0, maxHits - entry.hits.length),
  };
}

/** Test helper: clear all tracked windows. */
export function resetRateLimits(): void {
  store.clear();
}

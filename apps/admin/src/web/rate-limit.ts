/** What the limiter says about one more request. */
export type RateDecision =
  | { readonly allowed: true }
  /** `first`: the first refusal of the window, the one worth logging. */
  | { readonly allowed: false; readonly first: boolean };

export type RateLimiter = { take(key: string): RateDecision };

/**
 * At most `limit` requests per key in each fixed window of `windowMs`, kept
 * in memory: a restart forgets the counts, which a single admin process can
 * afford.
 */
export function createRateLimiter(settings: {
  readonly limit: number;
  readonly windowMs: number;
  readonly now?: () => number;
}): RateLimiter {
  const now = settings.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  return {
    take(key) {
      const at = now();
      for (const [seen, window] of windows) {
        if (at - window.start >= settings.windowMs) windows.delete(seen);
      }
      const window = windows.get(key) ?? { start: at, count: 0 };
      window.count += 1;
      windows.set(key, window);
      if (window.count <= settings.limit) return { allowed: true };
      return { allowed: false, first: window.count === settings.limit + 1 };
    },
  };
}

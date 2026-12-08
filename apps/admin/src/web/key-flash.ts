import type { NewAppKey } from "@iamlucasb/metered-protocol";

/** How long a new key waits to be shown, after its creation. */
const TTL_MS = 5 * 60_000;

/**
 * New app keys on their way from the form that created them to the page
 * that shows them once (post, redirect, get): held in memory only, for the
 * session and the client they were made for, given back once, forgotten
 * after five minutes. Never in a URL, a log or the database; an admin
 * restarted in between loses them, and the operator revokes those keys.
 */
export type KeyFlash = {
  put(sessionId: number, clientId: number, created: readonly NewAppKey[]): void;
  /** The keys, once; none when there are none, or they are too old. */
  take(sessionId: number, clientId: number): readonly NewAppKey[];
};

export function createKeyFlash(options: {
  readonly now?: () => number;
}): KeyFlash {
  const now = options.now ?? Date.now;
  const held = new Map<string, { created: readonly NewAppKey[]; at: number }>();
  const slot = (sessionId: number, clientId: number) =>
    `${sessionId}:${clientId}`;
  const forgetOld = () => {
    for (const [name, entry] of held) {
      if (now() - entry.at > TTL_MS) held.delete(name);
    }
  };
  return {
    put(sessionId, clientId, created) {
      forgetOld();
      held.set(slot(sessionId, clientId), { created, at: now() });
    },
    take(sessionId, clientId) {
      forgetOld();
      const name = slot(sessionId, clientId);
      const entry = held.get(name);
      held.delete(name);
      return entry?.created ?? [];
    },
  };
}

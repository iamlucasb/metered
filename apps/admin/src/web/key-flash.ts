import type { NewAppKey } from "@iamlucasb/metered-protocol";

/** How long a new key waits to be shown, after its creation. */
const TTL_MS = 5 * 60_000;

/**
 * A new app key on its way from the form that created it to the page that
 * shows it once (post, redirect, get): held in memory only, for the
 * session and the client it was made for, given back once, forgotten after
 * five minutes. Never in a URL, a log or the database; an admin restarted
 * in between loses it, and the operator revokes that key.
 */
export type KeyFlash = {
  put(sessionId: number, clientId: number, created: NewAppKey): void;
  /** The key, once; null when there is none, or it is too old. */
  take(sessionId: number, clientId: number): NewAppKey | null;
};

export function createKeyFlash(options: {
  readonly now?: () => number;
}): KeyFlash {
  const now = options.now ?? Date.now;
  const held = new Map<string, { created: NewAppKey; at: number }>();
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
      return entry?.created ?? null;
    },
  };
}

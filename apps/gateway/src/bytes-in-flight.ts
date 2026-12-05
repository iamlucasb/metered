/**
 * The bytes the calls in flight hold, the whole gateway together
 * (ADR 0034): their request bodies, and the JSON responses kept to read
 * their usage. A call takes its bytes as they come, and gives them all back
 * when it ends.
 */
export type BytesInFlight = {
  /** A new call's share, holding nothing yet. */
  hold(): CallBytes;
};

/** The bytes one call in flight holds. */
export type CallBytes = {
  /**
   * Takes `bytes` more for the call; false, taking nothing, when the
   * gateway's cap has no room for them.
   */
  take(bytes: number): boolean;
  /** Gives back `bytes` the call no longer holds. */
  give(bytes: number): void;
  /** Gives back everything the call holds: once it has ended. */
  release(): void;
};

export function createBytesInFlight(maxBytes: number): BytesInFlight {
  let held = 0;
  return {
    hold() {
      let mine = 0;
      return {
        take(bytes) {
          if (held + bytes > maxBytes) return false;
          held += bytes;
          mine += bytes;
          return true;
        },
        give(bytes) {
          const given = Math.min(bytes, mine);
          held -= given;
          mine -= given;
        },
        release() {
          held -= mine;
          mine = 0;
        },
      };
    },
  };
}

/**
 * The headers a consuming app adds to every call it sends through the
 * gateway, so the gateway can meter the call per copy and per attempt.
 * Their values are opaque references: never a learner, course or file name.
 */
export const USAGE_REF_HEADERS = {
  copyRef: "X-Copy-Ref",
  attemptRef: "X-Attempt-Ref",
} as const;

import { z } from "zod";
import { USAGE_REF_HEADERS } from "./usage-ref-headers.ts";

/**
 * A copy ref or an attempt ref: an opaque random identifier chosen by the
 * consuming app, 16 to 64 characters of `A-Z a-z 0-9 _ -` (a UUID, a
 * base64url token). The bounds keep out names, emails and file paths, and the
 * lower one keeps out the reserved {@link INTERNAL_USAGE_REF}.
 */
export const usageRefSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/**
 * The ref the gateway files a call under when it carries neither a copy ref
 * nor an attempt ref: a call tied to no copy, such as preparing reference
 * material. An app cannot send it: it does not match {@link usageRefSchema}.
 */
export const INTERNAL_USAGE_REF = "internal";

export type UsageRefs =
  | { readonly ok: true; readonly copyRef: string; readonly attemptRef: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The copy and attempt refs of a call, from its headers. Both absent: the
 * internal ref. One absent, or one malformed: refused, with a reason that
 * names the header, never its value.
 */
export function readUsageRefs(headers: Headers): UsageRefs {
  const copyRef = headers.get(USAGE_REF_HEADERS.copyRef);
  const attemptRef = headers.get(USAGE_REF_HEADERS.attemptRef);
  if (copyRef === null && attemptRef === null) {
    return {
      ok: true,
      copyRef: INTERNAL_USAGE_REF,
      attemptRef: INTERNAL_USAGE_REF,
    };
  }
  if (copyRef === null || attemptRef === null) {
    return {
      ok: false,
      reason: `${USAGE_REF_HEADERS.copyRef} and ${USAGE_REF_HEADERS.attemptRef} come together`,
    };
  }
  if (!usageRefSchema.safeParse(copyRef).success) {
    return { ok: false, reason: `malformed ${USAGE_REF_HEADERS.copyRef}` };
  }
  if (!usageRefSchema.safeParse(attemptRef).success) {
    return { ok: false, reason: `malformed ${USAGE_REF_HEADERS.attemptRef}` };
  }
  return { ok: true, copyRef, attemptRef };
}

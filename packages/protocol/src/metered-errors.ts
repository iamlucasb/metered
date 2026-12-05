import { z } from "zod";
import { METERED_HEADERS } from "./metered-headers.ts";

// The errors metered produces itself, as the gateway answers them to a
// consuming app: a status, the `X-Metered-Error: <type>` header and the body
// `{ "error": { "type", "message" } }`, plus numbers for exhausted credits.
// Never content (ADR 0005). A provider's error goes through unchanged
// (ADR 0003), without the header: the header, not the body, tells them apart.

/** Each error type metered answers, with its status. */
export const METERED_ERROR_STATUS = {
  // The call or report is malformed, or not one the gateway relays.
  invalid_usage_ref: 400,
  unsupported_query: 400,
  unsupported_header: 400,
  unsupported_body: 400,
  unsupported_option: 400,
  unsupported_tool: 400,
  missing_model: 400,
  request_not_read: 400,
  invalid_consumption_report: 400,
  invalid_idempotency_key: 400,
  invalid_month: 400,
  /**
   * The call's region prefix names a region the gateway does not serve for
   * its provider: it never sends the call elsewhere (ADR 0037).
   */
  region_not_served: 400,
  // Who calls.
  invalid_app_key: 401,
  unsigned_request: 401,
  /** The client's live balance is under its threshold. */
  credits_exhausted: 402,
  // What the app key may do.
  operation_not_allowed: 403,
  model_not_allowed: 403,
  model_not_priced: 403,
  /** The app key belongs to no client. */
  app_not_attached: 403,
  unknown_route: 404,
  request_timeout: 408,
  idempotency_key_reused: 409,
  request_too_large: 413,
  attempt_without_calls: 422,
  too_many_concurrent_calls: 429,
  safety_cap_reached: 429,
  gateway_error: 500,
  provider_unreachable: 502,
  provider_not_configured: 503,
  /** The gateway has received no state of the app's client yet. */
  balance_unknown: 503,
  provider_timeout: 504,
} as const;
export type MeteredErrorType = keyof typeof METERED_ERROR_STATUS;

const meteredErrorTypeSchema = z.enum(
  Object.keys(METERED_ERROR_STATUS) as [
    MeteredErrorType,
    ...MeteredErrorType[],
  ],
);

/** The error body; only exhausted credits carry numbers, in hundredths. */
export const meteredErrorSchema = z.strictObject({
  error: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("credits_exhausted"),
      message: z.string(),
      balanceHundredths: z.number().int(),
      thresholdHundredths: z.number().int(),
      /** The version of the client state the balance starts from. */
      version: z.number().int().nonnegative(),
    }),
    z.strictObject({
      type: meteredErrorTypeSchema.exclude(["credits_exhausted"]),
      message: z.string(),
    }),
  ]),
});
export type MeteredError = z.infer<typeof meteredErrorSchema>["error"];

/**
 * The metered error of a response, from its status, headers and parsed JSON
 * body; null for a provider's error or anything else, that is when the
 * `X-Metered-Error` header is missing or disagrees with the body or status.
 */
export function readMeteredError(
  status: number,
  headers: Headers,
  body: unknown,
): MeteredError | null {
  const parsed = meteredErrorSchema.safeParse(body);
  if (!parsed.success) return null;
  const { error } = parsed.data;
  return headers.get(METERED_HEADERS.error) === error.type &&
    METERED_ERROR_STATUS[error.type] === status
    ? error
    : null;
}

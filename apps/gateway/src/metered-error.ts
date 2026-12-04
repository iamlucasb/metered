import {
  METERED_ERROR_STATUS,
  METERED_HEADERS,
  type MeteredError,
  type MeteredErrorType,
} from "@iamlucasb/metered-protocol";

// The errors the gateway answers itself, as the protocol package defines
// them: the type sets the status, and the `X-Metered-Error` and
// `X-Metered-Request-Id` headers tell the app it is not a provider's error.
// A provider's response never goes through here (ADR 0003).

/** A metered error without numbers: all but exhausted credits. */
export type PlainMeteredErrorType = Exclude<
  MeteredErrorType,
  "credits_exhausted"
>;

/** A new request id, for the response and the gateway's log line. */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/** The response of a metered error; its message never holds content. */
export function meteredError(
  type: PlainMeteredErrorType,
  message: string,
  requestId: string,
): Response {
  return response({ type, message }, requestId);
}

/**
 * The response of exhausted credits: the client's live balance, its
 * threshold and the version of the state it starts from, numbers only.
 */
export function creditsExhausted(
  balance: {
    readonly balanceHundredths: number;
    readonly thresholdHundredths: number;
    readonly version: number;
  },
  requestId: string,
): Response {
  return response(
    {
      type: "credits_exhausted",
      message: "The client's credits are under its threshold.",
      balanceHundredths: balance.balanceHundredths,
      thresholdHundredths: balance.thresholdHundredths,
      version: balance.version,
    },
    requestId,
  );
}

function response(error: MeteredError, requestId: string): Response {
  const { type } = error;
  return Response.json(
    { error },
    {
      status: METERED_ERROR_STATUS[type],
      headers: {
        [METERED_HEADERS.error]: type,
        [METERED_HEADERS.requestId]: requestId,
      },
    },
  );
}

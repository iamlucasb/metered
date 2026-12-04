import { utcTimeSchema } from "./consumption-api.ts";

/**
 * The headers the gateway adds to the responses it sends a consuming app,
 * never to the request it relays to a provider. Provider bodies stay
 * unchanged (ADR 0003): what metered says goes in these headers.
 */
export const METERED_HEADERS = {
  /** The client's live balance, in integer hundredths of a credit. */
  balance: "X-Metered-Balance",
  /** The balance under which the client's apps are refused, in hundredths. */
  threshold: "X-Metered-Threshold",
  /** The version of the client state the live balance starts from. */
  version: "X-Metered-Version",
  /** When the gateway received that client state, UTC. */
  asOf: "X-Metered-As-Of",
  /** The error type, on an error metered produces itself, never a provider's. */
  error: "X-Metered-Error",
  /** The id of the request in the gateway's logs. */
  requestId: "X-Metered-Request-Id",
} as const;

/** The live balance a gateway response carries. */
export type BalanceHeaders = {
  readonly balanceHundredths: number;
  readonly thresholdHundredths: number;
  readonly version: number;
  readonly asOf: string;
};

const INTEGER = /^-?\d{1,15}$/;
const COUNT = /^\d{1,15}$/;

/**
 * The live balance of a gateway response, from its headers; null when one
 * of them is missing or malformed, as on a gateway that does not send them.
 */
export function readBalanceHeaders(headers: Headers): BalanceHeaders | null {
  const balance = headers.get(METERED_HEADERS.balance) ?? "";
  const threshold = headers.get(METERED_HEADERS.threshold) ?? "";
  const version = headers.get(METERED_HEADERS.version) ?? "";
  const asOf = headers.get(METERED_HEADERS.asOf) ?? "";
  if (
    !INTEGER.test(balance) ||
    !INTEGER.test(threshold) ||
    !COUNT.test(version) ||
    !utcTimeSchema.safeParse(asOf).success
  ) {
    return null;
  }
  return {
    balanceHundredths: Number(balance),
    thresholdHundredths: Number(threshold),
    version: Number(version),
    asOf,
  };
}

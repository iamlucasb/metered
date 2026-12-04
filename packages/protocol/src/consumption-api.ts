import { z } from "zod";
import { monthSchema } from "./internal-api.ts";
import { usageRefSchema } from "./usage-ref.ts";

// What a consuming app calls on the gateway's relay port, besides the
// providers' routes: it reports each finished copy, and reads its client's
// credit balance and statement (ADR 0019). Each request carries the app key
// and an Ed25519 signature by the app's own key, under the app's name as key
// id (`signed-request.ts`). Amounts are integer hundredths of a credit.
// Nothing here holds content, a name or a label: refs only (ADR 0005).

/** The consumption paths of the gateway's relay port. */
export const CONSUMPTION_API_PATHS = {
  /** POST a {@link ConsumptionReport}, with `Idempotency-Key: <copyRef>`. */
  consumptions: "/v1/consumptions",
  /** GET: the client's live balance, and whether the app is blocked. */
  balance: "/v1/balance",
  /** GET `?month=YYYY-MM`: the copies reported that month and their debits. */
  statement: "/v1/statement",
} as const;

/** The header that makes a report safe to send again: the copy ref. */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/** A UTC time, `2030-01-15T10:00:00Z` or with milliseconds. */
export const utcTimeSchema = z.iso.datetime();

const count = z.number().int().nonnegative();

/**
 * A copy the app has finished and bills its client for: the copy, its last
 * attempt (the only one debited, ADR 0004) and when it finished.
 */
export const consumptionReportSchema = z.strictObject({
  copyRef: usageRefSchema,
  attemptRef: usageRefSchema,
  finishedAt: utcTimeSchema,
});
export type ConsumptionReport = z.infer<typeof consumptionReportSchema>;

/**
 * The gateway's answer to a report, the same on every replay: the report as
 * recorded, and when the gateway received it first. The debit comes later,
 * from the admin, in the statement.
 */
export const consumptionReceiptSchema = z.strictObject({
  copyRef: usageRefSchema,
  attemptRef: usageRefSchema,
  finishedAt: utcTimeSchema,
  reportedAt: utcTimeSchema,
});
export type ConsumptionReceipt = z.infer<typeof consumptionReceiptSchema>;

/**
 * The client's live balance, as the gateway computes it before each call:
 * the last client state the admin sent (`version`, received at `asOf`) less
 * the cost of the client's calls ended since. The same as the
 * `X-Metered-*` headers of a relayed response. The app keeps it as its
 * local copy.
 */
export const creditBalanceSchema = z.strictObject({
  app: z.string(),
  balanceHundredths: z.number().int(),
  /** The balance under which the client is alerted by mail. */
  lowBalanceThresholdHundredths: count,
  /** When the gateway received the client state the balance starts from. */
  asOf: utcTimeSchema,
  /** Reports of this app the admin has not debited yet. */
  pendingReports: count,
  /** The balance under which the client's apps are refused; may be negative. */
  thresholdHundredths: z.number().int(),
  /** The version of the client state the balance starts from. */
  version: count,
  /** The balance is under the threshold: the gateway refuses new calls. */
  blocked: z.boolean(),
});
export type CreditBalance = z.infer<typeof creditBalanceSchema>;

export const statementLineSchema = z.strictObject({
  copyRef: usageRefSchema,
  attemptRef: usageRefSchema,
  finishedAt: utcTimeSchema,
  reportedAt: utcTimeSchema,
  /** Null until the admin has debited the copy. */
  debitedHundredths: count.nullable(),
  /** The debit was given back to the client in full. */
  refunded: z.boolean(),
});
export type StatementLine = z.infer<typeof statementLineSchema>;

/** The copies an app reported in a month (by `reportedAt`, UTC), oldest first. */
export const statementSchema = z.strictObject({
  app: z.string(),
  month: monthSchema,
  lines: z.array(statementLineSchema),
  /** The month's debits, refunds deducted. */
  debitedHundredths: z.number().int(),
});
export type Statement = z.infer<typeof statementSchema>;

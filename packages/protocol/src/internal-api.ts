import { z } from "zod";
import { PROVIDERS } from "./price-list";
import { INTERNAL_USAGE_REF, usageRefSchema } from "./usage-ref";

// The gateway's internal API: what the admin reads and changes on the
// gateway, on a port of its own, every request signed by the admin
// (`signed-request.ts`). Usage records hold no content (ADR 0005), and
// neither does anything here.

/** The paths of the internal API. */
export const INTERNAL_API_PATHS = {
  /** GET: every month with calls, newest first. */
  usageMonths: "/v1/usage/months",
  /** GET `?month=YYYY-MM`: the month per app, provider and model. */
  monthUsage: "/v1/usage/month",
  /** GET `?month=YYYY-MM&ref=…`: the copies, newest first; either filter may be left out. */
  copyUsage: "/v1/usage/copies",
  /** GET `?month=YYYY-MM`: the text of `usage:summary`, tab-separated. */
  usageSummary: "/v1/usage/summary",
  /** GET: the app keys; POST `{ app }`: a new key, shown once. */
  appKeys: "/v1/app-keys",
  /** POST: revokes the key. */
  revokeAppKey: (id: number) => `/v1/app-keys/${id}/revoke`,
  /** GET: the price list the gateway prices calls with. */
  priceList: "/v1/price-list",
} as const;

/** A month, `YYYY-MM`, in UTC. */
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/** An app name: a short lowercase slug, such as `sample-app-preprod`. */
export const appNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

/** What a ref search may hold: part of a copy ref, or the internal ref. */
export const refSearchSchema = z.union([
  z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  z.literal(INTERNAL_USAGE_REF),
]);

const count = z.number().int().nonnegative();

/** Integer micro-dollars (ADR 0011). */
const microUsd = z.number().int().nonnegative();

const usageCountersSchema = z.strictObject({
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteTokens: count,
  outputTokens: count,
  units: count,
});

/**
 * Totals shared by every usage view. A failed call is one that did not end
 * as a completed response with a status below 400.
 */
const callTotalsShape = {
  calls: count,
  /** Calls recorded without a cost: their model had no price. */
  callsWithoutPrice: count,
  /**
   * Calls recorded without a cost: the provider may have billed them, but
   * their usage could not be read (none in a success, or a response cut).
   */
  callsWithUnknownUsage: count,
  failedCalls: count,
  /** The cost of the priced calls with known usage. */
  costMicroUsd: microUsd,
};

export const usageMonthSchema = z.strictObject({
  month: monthSchema,
  ...callTotalsShape,
});
export type UsageMonth = z.infer<typeof usageMonthSchema>;
export const usageMonthsSchema = z.array(usageMonthSchema);

export const appModelUsageSchema = z.strictObject({
  app: z.string(),
  provider: z.enum(PROVIDERS),
  model: z.string().nullable(),
  ...callTotalsShape,
  usage: usageCountersSchema,
});
export type AppModelUsage = z.infer<typeof appModelUsageSchema>;

export const monthUsageSchema = z.strictObject({
  month: monthSchema,
  rows: z.array(appModelUsageSchema),
  /** The price list versions the month's calls were priced with. */
  priceListVersions: z.array(z.string()),
});
export type MonthUsage = z.infer<typeof monthUsageSchema>;

export const copyUsageSchema = z.strictObject({
  copyRef: z.union([usageRefSchema, z.literal(INTERNAL_USAGE_REF)]),
  app: z.string(),
  /** Distinct attempt refs: every attempt is counted, billed or not. */
  attempts: count,
  ...callTotalsShape,
  firstCallAt: z.string(),
  lastCallAt: z.string(),
});
export type CopyUsage = z.infer<typeof copyUsageSchema>;

export const copyUsageListSchema = z.strictObject({
  copies: z.array(copyUsageSchema),
  /** More copies matched than the list holds. */
  truncated: z.boolean(),
});
export type CopyUsageList = z.infer<typeof copyUsageListSchema>;

/** An app key as listed: never the key, never its hash. */
export const appKeyListingSchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type AppKeyListing = z.infer<typeof appKeyListingSchema>;
export const appKeyListingsSchema = z.array(appKeyListingSchema);

export const newAppKeyRequestSchema = z.strictObject({ app: appNameSchema });

/** A new app key: the only time the key itself leaves the gateway. */
export const newAppKeySchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  key: z.string(),
});
export type NewAppKey = z.infer<typeof newAppKeySchema>;

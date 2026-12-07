import { z } from "zod";
import { PROVIDERS } from "./price-list.ts";
import { INTERNAL_USAGE_REF, usageRefSchema } from "./usage-ref.ts";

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
  /** GET `?month=YYYY-MM`: the month per UTC day, for the admin's charts. */
  usageDays: "/v1/usage/days",
  /** GET `?month=YYYY-MM&ref=…`: the copies, newest first; either filter may be left out. */
  copyUsage: "/v1/usage/copies",
  /** GET `?month=YYYY-MM`: the text of `usage:summary`, tab-separated. */
  usageSummary: "/v1/usage/summary",
  /**
   * GET `?after=<usage record id>`: the {@link EndedCallsPage} of the calls
   * ended after that record, per app and copy ref, what the admin debits
   * (ADR 0039). Without `after`: no call, and the gateway's last record,
   * where a first reader starts.
   */
  endedCalls: "/v1/usage/ended-calls",
  /** GET: the app keys; POST `{ app }`: a new key, shown once. */
  appKeys: "/v1/app-keys",
  /** POST: revokes the key. */
  revokeAppKey: (id: number) => `/v1/app-keys/${id}/revoke`,
  /** GET: the key's {@link AppKeyLimits}; PUT: new ones, all fields. */
  appKeyLimits: (id: number) => `/v1/app-keys/${id}/limits`,
  /**
   * GET: the price list the gateway prices calls with; POST a
   * price list: activates it (409 when its version is held with other
   * prices).
   */
  priceList: "/v1/price-list",
  /** GET `?after=<id>`: the consumption reports after that id, oldest first. */
  consumptionReports: "/v1/consumption-reports",
  /** POST {@link ConsumptionDebits}: what the admin debited per report. */
  consumptionDebits: "/v1/consumption-reports/debits",
  /** POST {@link CreditBalances}: every app's balance, replacing the last ones. */
  creditBalances: "/v1/credit-balances",
  /**
   * GET: the {@link ClientState} the gateway holds for each client; POST a
   * client state: kept if its version is above the one held (409 when it
   * is not, with the state held).
   */
  clientStates: "/v1/client-states",
  /**
   * GET: the {@link ClientLiveBalance} of each client the gateway holds a
   * state of, as it counts it before each call (ADR 0032, ADR 0033).
   */
  clientLiveBalances: "/v1/client-live-balances",
  /** GET: the apps' public signing keys; POST `{ app, publicKey }`: a new one. */
  appSigningKeys: "/v1/app-signing-keys",
  /** POST: revokes the signing key. */
  revokeAppSigningKey: (id: number) => `/v1/app-signing-keys/${id}/revoke`,
  /**
   * GET: the {@link GatewayAlerts} the gateway counted since it started,
   * which the admin mails the operator about (ADR 0040).
   */
  gatewayAlerts: "/v1/alerts",
} as const;

/** A month, `YYYY-MM`, in UTC. */
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/**
 * An app name: a short lowercase slug, such as `sample-app-preprod`. `admin`
 * is reserved: it is the admin's key id on signed requests.
 */
export const appNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .refine((name) => name !== "admin", "admin is reserved");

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

/** A day's totals, every app together: counters and cost only. */
export const usageDaySchema = z.strictObject({
  /** `YYYY-MM-DD`, in UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ...callTotalsShape,
});
export type UsageDay = z.infer<typeof usageDaySchema>;
export const usageDaysSchema = z.array(usageDaySchema);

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

export const newAppKeyRequestSchema = z.strictObject({ app: appNameSchema });

/**
 * What a call asks of its provider, named with the provider: the
 * operations an app key may be limited to.
 */
export const PROVIDER_OPERATIONS = [
  "openai/responses",
  "openai/embeddings",
  "gemini/generateContent",
  "gemini/streamGenerateContent",
  "mistral/ocr",
  "mistral/embeddings",
] as const;
export type ProviderOperation = (typeof PROVIDER_OPERATIONS)[number];

/** A model named with its provider, such as `openai/example-model`. */
export const providerModelSchema = z
  .string()
  .regex(/^(openai|gemini|mistral)\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);

const positiveMicroUsd = z.number().int().positive();

/**
 * What an app key may spend and call (ADR 0024). The safety caps hold over
 * rolling windows, the last 24 hours and the last 30 days, in integer
 * micro-dollars: a call is refused when the cost of the key's calls in the
 * window, plus the reserved cost of each call in flight and of this one,
 * would pass a cap. A call of unknown cost counts at the reserved cost.
 */
export const appKeyLimitsSchema = z
  .strictObject({
    safetyCapPerDayMicroUsd: positiveMicroUsd,
    safetyCapPer30DaysMicroUsd: positiveMicroUsd,
    /** The worst-case cost counted for a call before its cost is known. */
    reservedCostPerCallMicroUsd: positiveMicroUsd,
    /** The operations the key may call; null: every one. */
    operations: z.array(z.enum(PROVIDER_OPERATIONS)).max(20).nullable(),
    /** The models the key may use; null: every model with a price. */
    models: z.array(providerModelSchema).max(200).nullable(),
    /** Models missing from the price list are refused unless this is true. */
    allowUnpricedModels: z.boolean(),
  })
  .refine(
    (limits) =>
      limits.safetyCapPerDayMicroUsd <= limits.safetyCapPer30DaysMicroUsd &&
      limits.reservedCostPerCallMicroUsd <= limits.safetyCapPerDayMicroUsd,
    "the reserved cost must fit in the day's cap, and the day's cap in the 30 days'",
  );
export type AppKeyLimits = z.infer<typeof appKeyLimitsSchema>;

/** The limits of a key that was never given any. */
export const DEFAULT_APP_KEY_LIMITS: AppKeyLimits = {
  safetyCapPerDayMicroUsd: 20_000_000,
  safetyCapPer30DaysMicroUsd: 200_000_000,
  reservedCostPerCallMicroUsd: 1_000_000,
  operations: null,
  models: null,
  allowUnpricedModels: false,
};

/**
 * What an active key spent against its safety caps: the cost of its calls
 * over the last 24 hours and the last 30 days, a call of unknown cost
 * counted at the reserved cost, as the caps count it; calls in flight left
 * out.
 */
export const appKeySpendSchema = z.strictObject({
  lastDayMicroUsd: microUsd,
  last30DaysMicroUsd: microUsd,
});
export type AppKeySpend = z.infer<typeof appKeySpendSchema>;

/** An app key as listed: never the key, never its hash. */
export const appKeyListingSchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  /** An active key's limits; null once revoked. */
  limits: appKeyLimitsSchema.nullable(),
  /** An active key's spend against its caps; null once revoked. */
  spend: appKeySpendSchema.nullable(),
});
export type AppKeyListing = z.infer<typeof appKeyListingSchema>;
export const appKeyListingsSchema = z.array(appKeyListingSchema);

/** A new app key: the only time the key itself leaves the gateway. */
export const newAppKeySchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  key: z.string(),
});
export type NewAppKey = z.infer<typeof newAppKeySchema>;

/**
 * A consumption report as the gateway keeps it: the app's report, when it
 * came, and the cost of the reported attempt's calls at that moment, frozen
 * (ADR 0019).
 */
export const consumptionReportRecordSchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  copyRef: usageRefSchema,
  attemptRef: usageRefSchema,
  finishedAt: z.string(),
  reportedAt: z.string(),
  /** The cost of the attempt's calls whose cost is known. */
  costMicroUsd: microUsd,
  calls: count,
  /** Calls without a cost: no price, or usage the gateway could not read. */
  callsWithUnknownCost: count,
});
export type ConsumptionReportRecord = z.infer<
  typeof consumptionReportRecordSchema
>;

export const consumptionReportPageSchema = z.strictObject({
  reports: z.array(consumptionReportRecordSchema),
  /** More reports follow the last one. */
  more: z.boolean(),
});
export type ConsumptionReportPage = z.infer<typeof consumptionReportPageSchema>;

/**
 * The calls of one copy ref of an app, or of its `internal` calls, ended in
 * a range of usage records: what one debit covers (ADR 0039). Counters,
 * cost and a time only.
 */
export const copyCallsSchema = z.strictObject({
  app: z.string(),
  copyRef: z.union([usageRefSchema, z.literal(INTERNAL_USAGE_REF)]),
  /** Calls completed with a status under 400, whatever the attempt: debited. */
  completedCalls: count,
  /** The cost of the completed calls whose cost is known. */
  costMicroUsd: microUsd,
  /** Completed calls without a cost: no price, or usage not read. */
  completedCallsWithUnknownCost: count,
  /** Calls that failed (status 400 or above, a timeout, a cut): never debited. */
  failedCalls: count,
  /** When the last of them ended, UTC. */
  lastEndedAt: z.string(),
});
export type CopyCalls = z.infer<typeof copyCallsSchema>;

/**
 * The calls ended in the usage records after the one asked for, through
 * `throughUsageId`, per app and copy ref; the next page starts after it.
 */
export const endedCallsPageSchema = z.strictObject({
  throughUsageId: z.number().int().nonnegative(),
  copies: z.array(copyCallsSchema),
  /** More usage records follow `throughUsageId`. */
  more: z.boolean(),
});
export type EndedCallsPage = z.infer<typeof endedCallsPageSchema>;

/** Integer hundredths of a credit. */
const hundredths = z.number().int();

/**
 * What the admin debited so far for each report's copy, for the apps'
 * statements: the copy's debits, over every sync, less those given back
 * (ADR 0039); all of them given back, their sum and `refunded`. It may
 * change at each sync, as later calls of the copy are debited.
 */
export const consumptionDebitsSchema = z.strictObject({
  debits: z
    .array(
      z.strictObject({
        reportId: z.number().int().positive(),
        debitedHundredths: hundredths.nonnegative(),
        refunded: z.boolean(),
      }),
    )
    .max(1000),
});
export type ConsumptionDebits = z.infer<typeof consumptionDebitsSchema>;

/**
 * Each app's credit balance, the balance of the client it belongs to,
 * computed by the admin at `asOf`. An app left out has no balance.
 */
export const creditBalancesSchema = z.strictObject({
  asOf: z.iso.datetime(),
  balances: z
    .array(
      z.strictObject({
        app: appNameSchema,
        balanceHundredths: hundredths,
        lowBalanceThresholdHundredths: hundredths.nonnegative(),
      }),
    )
    .max(1000),
});
export type CreditBalances = z.infer<typeof creditBalancesSchema>;

/**
 * A client's full state, as the admin sends it to the gateway (ADR 0031):
 * never a delta, so a lost send is repaired by the next one. The version
 * goes up by one at each change of the state; the gateway keeps the
 * highest and refuses an older or equal one.
 */
export const clientStateSchema = z.strictObject({
  clientId: z.number().int().positive(),
  version: z.number().int().positive(),
  balanceHundredths: hundredths,
  /** The blocking threshold; it may be negative (an overdraft). */
  blockingThresholdHundredths: hundredths,
  /**
   * The client rate: hundredths of a credit for a million dollars of real
   * cost (2 300 hundredths a dollar: 2 300 000 000).
   */
  rateHundredthsPerMillionUsd: z.number().int().positive(),
  /** The apps whose calls the client pays for, each once. */
  apps: z
    .array(appNameSchema)
    .max(1000)
    .refine((apps) => new Set(apps).size === apps.length, "an app once"),
  /**
   * The last usage record whose calls the balance has debited (ADR 0039):
   * the live balance deducts the calls after it. Left out, the calls ended
   * after the gateway received the state.
   */
  debitedThroughUsageId: z.number().int().nonnegative().optional(),
});
export type ClientState = z.infer<typeof clientStateSchema>;
export const clientStatesSchema = z.array(clientStateSchema);

/**
 * A client's live balance, as the gateway counts it before each call
 * (ADR 0032): the state it holds less the cost of the client's calls ended
 * since. Numbers only; the admin's balance alerts follow it (ADR 0033).
 */
export const clientLiveBalanceSchema = z.strictObject({
  clientId: z.number().int().positive(),
  /** The version of the client state the balance starts from. */
  version: z.number().int().positive(),
  balanceHundredths: hundredths,
  /** The blocking threshold of that state; it may be negative. */
  thresholdHundredths: hundredths,
  /** Strictly under the threshold: the gateway refuses the client's calls. */
  blocked: z.boolean(),
  /** When the gateway received the state, UTC. */
  asOf: z.iso.datetime(),
});
export type ClientLiveBalance = z.infer<typeof clientLiveBalanceSchema>;
export const clientLiveBalancesSchema = z.array(clientLiveBalanceSchema);

/** An app's public signing key: what checks its consumption requests. */
export const appSigningKeyListingSchema = z.strictObject({
  id: z.number().int().positive(),
  app: z.string(),
  /** Base64url SPKI DER of an Ed25519 public key. */
  publicKey: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type AppSigningKeyListing = z.infer<typeof appSigningKeyListingSchema>;
export const appSigningKeyListingsSchema = z.array(appSigningKeyListingSchema);

export const newAppSigningKeyRequestSchema = z.strictObject({
  app: appNameSchema,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{40,120}$/),
});

/**
 * A model as an alert names it: a provider's model id, never free text.
 * The gateway counts a name outside it under a null model.
 */
export const alertModelSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);

/** A code: an operation, an outcome or a metered error type. */
const alertCodeSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

const alertCount = z.number().int().positive();

/**
 * How many times the gateway met one alert since it started, under its
 * codes, app, key and model only (ADR 0005, ADR 0040): a safety cap reached,
 * a call of unknown usage, a call without a price, the calls a stopped
 * gateway left in flight, a call refused under its metered error type.
 */
export const gatewayAlertCountSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("safety_cap_reached"),
    app: z.string().max(128),
    keyId: z.number().int().positive(),
    window: z.enum(["24h", "30d"]),
    count: alertCount,
  }),
  z.strictObject({
    kind: z.literal("usage_unknown"),
    provider: z.enum(PROVIDERS),
    operation: alertCodeSchema,
    model: alertModelSchema.nullable(),
    outcome: alertCodeSchema,
    count: alertCount,
  }),
  z.strictObject({
    kind: z.literal("price_missing"),
    provider: z.enum(PROVIDERS),
    model: alertModelSchema.nullable(),
    count: alertCount,
  }),
  z.strictObject({
    kind: z.literal("calls_interrupted"),
    /** When the oldest of them started. */
    oldestStartedAt: z.string().max(64),
    count: alertCount,
  }),
  z.strictObject({
    kind: z.literal("call_refused"),
    reason: alertCodeSchema,
    count: alertCount,
  }),
]);
export type GatewayAlertCount = z.infer<typeof gatewayAlertCountSchema>;

/**
 * The alerts the gateway counted since it started, in its memory only: the
 * counts only grow while `runId` stays, and start again under a new one
 * when the gateway restarts (ADR 0040).
 */
export const gatewayAlertsSchema = z.strictObject({
  /** A random id of the gateway's run: a new one at each start. */
  runId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  startedAt: z.iso.datetime(),
  counts: z.array(gatewayAlertCountSchema).max(1000),
});
export type GatewayAlerts = z.infer<typeof gatewayAlertsSchema>;

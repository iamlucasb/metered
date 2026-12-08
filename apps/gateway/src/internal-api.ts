import {
  type AppKeyLimits,
  type AppKeyListing,
  type AppModelUsage,
  type AppSigningKeyListing,
  appKeyLimitsSchema,
  type ClientLiveBalance,
  type ClientState,
  type ConsumptionReportPage,
  type CopyUsageList,
  clientStateSchema,
  consumptionDebitsSchema,
  createSignedRequestVerifier,
  creditBalancesSchema,
  type EndedCallsPage,
  type GatewayAlerts,
  INTERNAL_API_PATHS,
  type MonthUsage,
  monthSchema,
  type NewAppKey,
  newAppKeyRequestSchema,
  newAppSigningKeyRequestSchema,
  type PriceList,
  priceListSchema,
  refSearchSchema,
  type SignedRequestVerifier,
  type UsageDay,
  type UsageMonth,
} from "@iamlucasb/metered-protocol";
import { type Context, Hono } from "hono";
import type { LogLine } from "./gateway";
import type { GatewayAlertCounter } from "./gateway-alerts";
import { appKeyLimitsSetLine } from "./key-command";
import { clientLiveBalances } from "./live-balance";
import type { PriceLists } from "./price-lists";
import type { ClientStateRules, Store } from "./store";
import { runUsageSummary } from "./usage-summary";

export type InternalApiDependencies = {
  readonly store: Pick<
    Store,
    | "addAppKey"
    | "listAppKeys"
    | "revokeAppKey"
    | "appKeyLimits"
    | "keySpend"
    | "setAppKeyLimits"
    | "monthUsage"
    | "usageMonths"
    | "usageDays"
    | "monthUsageByApp"
    | "copyUsage"
    | "lastUsageId"
    | "endedCalls"
    | "addAppSigningKey"
    | "listAppSigningKeys"
    | "revokeAppSigningKey"
    | "consumptionReports"
    | "recordConsumptionDebits"
    | "replaceCreditBalances"
    | "acceptClientState"
    | "clientStates"
    | "clientSpends"
  >;
  /** The price list in force; the admin activates the ones it approves. */
  readonly priceLists: Pick<PriceLists, "active" | "activate">;
  /** The alerts counted since the gateway started (ADR 0040). */
  readonly alerts: Pick<GatewayAlertCounter, "read">;
  /** Checks the admin's signature on each request (ADR 0015). */
  readonly verifier: SignedRequestVerifier;
  /** What a client state must respect to be kept (ADR 0031). */
  readonly clientStateRules: ClientStateRules;
  readonly log: (line: LogLine) => void;
  /** Requests a minute, all callers together; default 600. */
  readonly requestsPerMinute?: number;
  readonly now?: () => number;
};

/** How the internal API answers each refused client state, and logs it. */
const CLIENT_STATE_REFUSALS = {
  stale: {
    status: 409,
    type: "stale_client_state",
    message: "The gateway holds this version or a newer one.",
    reason: "stale version",
  },
  too_far: {
    status: 409,
    type: "version_step_too_large",
    message: "The version is too far above the one the gateway holds.",
    reason: "version step too large",
  },
  under_floor: {
    status: 422,
    type: "threshold_under_floor",
    message: "The threshold is under the gateway's floor.",
    reason: "threshold under floor",
  },
} as const;

export type InternalApi = Hono<{ Variables: { body: Uint8Array } }>;

/** The most copies one list returns. */
const COPY_LIST_LIMIT = 200;

/** The most consumption reports one page holds. */
const REPORT_PAGE_LIMIT = 500;

/** The most usage records one page of ended calls covers. */
const ENDED_CALLS_PAGE_RECORDS = 5_000;

/** The signed body of a request, as JSON; undefined when it is not. */
function jsonBody(c: Context<{ Variables: { body: Uint8Array } }>): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(c.get("body")));
  } catch {
    return undefined;
  }
}

/** An Ed25519 public key in base64url SPKI DER. */
function isEd25519PublicKey(publicKey: string): boolean {
  try {
    createSignedRequestVerifier(publicKey);
    return true;
  } catch {
    return false;
  }
}

function apiError(
  status: 400 | 401 | 404 | 409 | 422 | 429,
  type: string,
  message: string,
  numbers: Record<string, unknown> = {},
) {
  return Response.json({ error: { type, message }, ...numbers }, { status });
}

/**
 * The gateway's internal API, served on its own port for the admin alone:
 * usage totals, the monthly summary, app keys and their limits, the
 * price list, and the alerts counted since the gateway started. Every
 * request must carry the admin's signature, checked before anything else.
 * It answers with counters, refs and costs only, never content (ADR 0005).
 */
export function createInternalApi(
  dependencies: InternalApiDependencies,
): InternalApi {
  const { store, priceLists, alerts, verifier, clientStateRules, log } =
    dependencies;
  const app: InternalApi = new Hono();
  const limit = dependencies.requestsPerMinute ?? 600;
  const now = dependencies.now ?? Date.now;
  // One fixed window of a minute for every caller: the admin is the only
  // legitimate one, and its pages make a few requests each.
  let window = { start: now(), count: 0 };

  app.use(async (_c, next) => {
    if (now() - window.start >= 60_000) window = { start: now(), count: 0 };
    window.count += 1;
    if (window.count > limit) {
      if (window.count === limit + 1) {
        log({
          level: "warn",
          msg: "internal request refused",
          status: 429,
          reason: "rate limited",
        });
      }
      return apiError(429, "rate_limited", "Too many requests.");
    }
    await next();
  });

  app.use(async (c, next) => {
    const check = await verifier.verify(c.req.raw);
    if (!check.ok) {
      log({
        level: "warn",
        msg: "internal request refused",
        status: 401,
        reason: check.reason,
      });
      return apiError(401, "unsigned_request", check.reason);
    }
    c.set("body", check.body);
    await next();
  });

  function month(value: string | undefined) {
    return monthSchema.safeParse(value);
  }
  const badMonth = () =>
    apiError(400, "invalid_month", "month must be YYYY-MM.");

  app.get(INTERNAL_API_PATHS.usageMonths, (c) =>
    c.json<UsageMonth[]>(store.usageMonths()),
  );

  app.get(INTERNAL_API_PATHS.monthUsage, (c) => {
    const parsed = month(c.req.query("month"));
    if (!parsed.success) return badMonth();
    const rows: AppModelUsage[] = store.monthUsageByApp(parsed.data);
    return c.json<MonthUsage>({
      month: parsed.data,
      rows,
      priceListVersions: store.monthUsage(parsed.data).priceListVersions,
    });
  });

  app.get(INTERNAL_API_PATHS.usageDays, (c) => {
    const parsed = month(c.req.query("month"));
    if (!parsed.success) return badMonth();
    return c.json<UsageDay[]>(store.usageDays(parsed.data));
  });

  app.get(INTERNAL_API_PATHS.copyUsage, (c) => {
    const monthQuery = c.req.query("month");
    const refQuery = c.req.query("ref");
    const parsedMonth =
      monthQuery === undefined ? undefined : month(monthQuery);
    if (parsedMonth !== undefined && !parsedMonth.success) return badMonth();
    const parsedRef =
      refQuery === undefined ? undefined : refSearchSchema.safeParse(refQuery);
    if (parsedRef !== undefined && !parsedRef.success) {
      return apiError(400, "invalid_ref", "ref holds A-Z a-z 0-9 _ - only.");
    }
    return c.json<CopyUsageList>(
      store.copyUsage({
        ...(parsedMonth?.success && { month: parsedMonth.data }),
        ...(parsedRef?.success && { ref: parsedRef.data }),
        limit: COPY_LIST_LIMIT,
      }),
    );
  });

  app.get(INTERNAL_API_PATHS.usageSummary, (c) => {
    const parsed = month(c.req.query("month"));
    if (!parsed.success) return badMonth();
    const { output } = runUsageSummary(["--month", parsed.data], store);
    return c.body(`${output}\n`, 200, {
      "content-type": "text/tab-separated-values; charset=utf-8",
    });
  });

  app.get(INTERNAL_API_PATHS.endedCalls, (c) => {
    const query = c.req.query("after");
    if (query === undefined) {
      return c.json<EndedCallsPage>({
        throughUsageId: store.lastUsageId(),
        copies: [],
        more: false,
      });
    }
    const after = Number(query);
    if (!/^\d+$/.test(query) || !Number.isSafeInteger(after)) {
      return apiError(400, "invalid_cursor", "after is a whole number.");
    }
    return c.json<EndedCallsPage>(
      store.endedCalls({ after, limit: ENDED_CALLS_PAGE_RECORDS }),
    );
  });

  app.get(INTERNAL_API_PATHS.appKeys, (c) =>
    c.json<AppKeyListing[]>(
      store.listAppKeys().map((key) => {
        if (key.revokedAt !== null) {
          return { ...key, limits: null, spend: null };
        }
        const limits = store.appKeyLimits(key.id);
        return {
          ...key,
          limits,
          spend: store.keySpend(
            key.id,
            Date.now(),
            limits.reservedCostPerCallMicroUsd,
          ),
        };
      }),
    ),
  );

  app.post(INTERNAL_API_PATHS.appKeys, (c) => {
    const parsed = newAppKeyRequestSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_app_name",
        "The app name must be a lowercase slug (a-z, 0-9, -).",
      );
    }
    const { id, key } = store.addAppKey(parsed.data.app);
    log({
      level: "info",
      msg: "app key added",
      keyId: id,
      app: parsed.data.app,
      origin: "internal-api",
    });
    return c.json<NewAppKey>({ id, app: parsed.data.app, key }, 201);
  });

  app.post("/v1/app-keys/:id/revoke", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || !store.revokeAppKey(id)) {
      return apiError(404, "unknown_app_key", "No active key with this id.");
    }
    log({
      level: "info",
      msg: "app key revoked",
      keyId: id,
      app: store.listAppKeys().find((listed) => listed.id === id)?.app ?? null,
      origin: "internal-api",
    });
    return c.json({ id, revoked: true });
  });

  /** The active key with this id, or null. */
  function activeKey(param: string) {
    const id = Number(param);
    if (!Number.isSafeInteger(id)) return null;
    return (
      store
        .listAppKeys()
        .find((listed) => listed.id === id && listed.revokedAt === null) ?? null
    );
  }
  const unknownKey = () =>
    apiError(404, "unknown_app_key", "No active key with this id.");

  app.get("/v1/app-keys/:id/limits", (c) => {
    const key = activeKey(c.req.param("id"));
    if (key === null) return unknownKey();
    return c.json<AppKeyLimits>(store.appKeyLimits(key.id));
  });

  app.put("/v1/app-keys/:id/limits", (c) => {
    const key = activeKey(c.req.param("id"));
    if (key === null) return unknownKey();
    const parsed = appKeyLimitsSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_limits",
        "Limits do not follow the schema.",
      );
    }
    if (!store.setAppKeyLimits(key.id, parsed.data)) return unknownKey();
    log(appKeyLimitsSetLine(key.id, key.app, parsed.data, "internal-api"));
    return c.json<AppKeyLimits>(parsed.data);
  });

  app.get(INTERNAL_API_PATHS.priceList, (c) =>
    c.json<PriceList>(priceLists.active()),
  );

  app.post(INTERNAL_API_PATHS.priceList, (c) => {
    const parsed = priceListSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_price_list",
        "The price list does not follow the schema.",
      );
    }
    if (priceLists.activate(parsed.data) === "conflict") {
      return apiError(
        409,
        "price_list_version_taken",
        "The gateway holds this version with other prices.",
      );
    }
    log({
      level: "info",
      msg: "price list activated",
      priceListVersion: parsed.data.version,
      pricesToConfirm: parsed.data.models.filter((price) => price.toConfirm)
        .length,
      origin: "internal-api",
    });
    return c.json({ version: parsed.data.version });
  });

  app.get(INTERNAL_API_PATHS.consumptionReports, (c) => {
    const after = Number(c.req.query("after") ?? "0");
    const limit = Number(c.req.query("limit") ?? String(REPORT_PAGE_LIMIT));
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    ) {
      return apiError(
        400,
        "invalid_cursor",
        "after and limit are whole numbers.",
      );
    }
    return c.json<ConsumptionReportPage>(
      store.consumptionReports({
        after,
        limit: Math.min(limit, REPORT_PAGE_LIMIT),
      }),
    );
  });

  app.post(INTERNAL_API_PATHS.consumptionDebits, (c) => {
    const parsed = consumptionDebitsSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_debits",
        "Debits do not follow the schema.",
      );
    }
    return c.json(store.recordConsumptionDebits(parsed.data.debits));
  });

  app.post(INTERNAL_API_PATHS.creditBalances, (c) => {
    const parsed = creditBalancesSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_balances",
        "Balances do not follow the schema.",
      );
    }
    if (!store.replaceCreditBalances(parsed.data)) {
      return apiError(
        409,
        "stale_balances",
        "Newer balances were already received.",
      );
    }
    return c.json({ apps: parsed.data.balances.length });
  });

  app.get(INTERNAL_API_PATHS.clientStates, (c) =>
    c.json<ClientState[]>(store.clientStates()),
  );

  app.get(INTERNAL_API_PATHS.clientLiveBalances, (c) =>
    c.json<ClientLiveBalance[]>(clientLiveBalances(store)),
  );

  app.post(INTERNAL_API_PATHS.clientStates, (c) => {
    const parsed = clientStateSchema.safeParse(jsonBody(c));
    if (!parsed.success) {
      return apiError(
        400,
        "invalid_client_state",
        "The client state does not follow the schema.",
      );
    }
    const state = parsed.data;
    const accepted = store.acceptClientState(
      state,
      clientStateRules,
      new Date(now()).toISOString(),
    );
    if (accepted.kind !== "accepted") {
      const refusal = CLIENT_STATE_REFUSALS[accepted.kind];
      log({
        level: "warn",
        msg: "client state refused",
        clientId: state.clientId,
        version: state.version,
        heldVersion: accepted.held?.version ?? null,
        reason: refusal.reason,
      });
      return apiError(
        refusal.status,
        refusal.type,
        refusal.message,
        accepted.kind === "under_floor"
          ? {
              thresholdFloorHundredths:
                clientStateRules.thresholdFloorHundredths,
            }
          : { held: accepted.held },
      );
    }
    log({
      level: "info",
      msg: "client state received",
      clientId: state.clientId,
      version: state.version,
    });
    return c.json({ clientId: state.clientId, version: state.version });
  });

  app.get(INTERNAL_API_PATHS.gatewayAlerts, (c) =>
    c.json<GatewayAlerts>(alerts.read()),
  );

  app.get(INTERNAL_API_PATHS.appSigningKeys, (c) =>
    c.json<AppSigningKeyListing[]>(store.listAppSigningKeys()),
  );

  app.post(INTERNAL_API_PATHS.appSigningKeys, (c) => {
    const parsed = newAppSigningKeyRequestSchema.safeParse(jsonBody(c));
    if (!parsed.success || !isEd25519PublicKey(parsed.data.publicKey)) {
      return apiError(
        400,
        "invalid_signing_key",
        "An app name and an Ed25519 public key (base64url SPKI) are needed.",
      );
    }
    const { id } = store.addAppSigningKey(
      parsed.data.app,
      parsed.data.publicKey,
    );
    return c.json({ id, app: parsed.data.app }, 201);
  });

  app.post("/v1/app-signing-keys/:id/revoke", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || !store.revokeAppSigningKey(id)) {
      return apiError(
        404,
        "unknown_signing_key",
        "No active signing key with this id.",
      );
    }
    return c.json({ id, revoked: true });
  });

  app.all("*", () =>
    apiError(404, "unknown_route", "No such route on the internal API."),
  );
  return app;
}

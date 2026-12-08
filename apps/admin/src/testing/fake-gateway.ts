import {
  type AppKeyListing,
  type AppSigningKeyListing,
  appKeyLimitsSchema,
  type ClientLiveBalance,
  type ClientState,
  type ConsumptionDebits,
  type ConsumptionReportRecord,
  type CopyCalls,
  type CopyUsage,
  type CreditBalances,
  clientStateSchema,
  consumptionDebitsSchema,
  createSignedRequestVerifier,
  creditBalancesSchema,
  DEFAULT_APP_KEY_LIMITS,
  type GatewayAlerts,
  INTERNAL_API_PATHS,
  type MonthUsage,
  newAppKeyRequestSchema,
  newAppSigningKeyRequestSchema,
  type PriceList,
  priceListSchema,
  type UsageDay,
  type UsageMonth,
} from "@iamlucasb/metered-protocol";
import { Hono } from "hono";

// Test support: the gateway's internal API as the admin sees it, in memory,
// checking the admin's signatures with the protocol's verifier. Fictitious
// apps, refs and prices only.

export const FAKE_PRICE_LIST: PriceList = priceListSchema.parse({
  version: "example-2030-01",
  currency: "USD",
  models: [
    {
      provider: "openai",
      model: "example-openai-text-model",
      toConfirm: false,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perMillionTokens: { input: 1, cachedInput: 0.1, output: 8 },
    },
    {
      provider: "mistral",
      model: "example-mistral-ocr-model",
      toConfirm: true,
      source: "https://provider.example/ocr-pricing",
      checkedOn: "2030-01-02",
      perUnit: { unit: "page", price: 0.001 },
    },
  ],
});

const NO_USAGE = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  units: 0,
};

export const FAKE_COPY_REF = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";

export const FAKE_MONTH_USAGE: MonthUsage = {
  month: "2030-01",
  rows: [
    {
      app: "sample-app-preprod",
      provider: "openai",
      model: "example-openai-text-model",
      calls: 40,
      callsWithoutPrice: 0,
      callsWithUnknownUsage: 2,
      failedCalls: 2,
      costMicroUsd: 12_345_678,
      usage: { ...NO_USAGE, inputTokens: 400_000, outputTokens: 20_000 },
    },
    {
      app: "sample-app-preprod",
      provider: "mistral",
      model: "example-mistral-ocr-model",
      calls: 10,
      callsWithoutPrice: 0,
      callsWithUnknownUsage: 0,
      failedCalls: 0,
      costMicroUsd: 250_000,
      usage: { ...NO_USAGE, units: 250 },
    },
    {
      app: "sample-app-prod",
      provider: "gemini",
      model: "example-gemini-unpriced-model",
      calls: 3,
      callsWithoutPrice: 3,
      callsWithUnknownUsage: 0,
      failedCalls: 1,
      costMicroUsd: 0,
      usage: { ...NO_USAGE, inputTokens: 9_000, outputTokens: 300 },
    },
  ],
  priceListVersions: ["example-2030-01"],
};

export const FAKE_USAGE_MONTHS: UsageMonth[] = [
  {
    month: "2030-01",
    calls: 53,
    callsWithoutPrice: 3,
    callsWithUnknownUsage: 2,
    failedCalls: 3,
    costMicroUsd: 12_595_678,
  },
  {
    month: "2029-12",
    calls: 12,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 0,
    failedCalls: 0,
    costMicroUsd: 1_000_000,
  },
];

/** The days of 2030-01 with calls: they add up to `FAKE_USAGE_MONTHS[0]`. */
export const FAKE_USAGE_DAYS: UsageDay[] = [
  {
    day: "2030-01-02",
    calls: 20,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 0,
    failedCalls: 1,
    costMicroUsd: 4_000_000,
  },
  {
    day: "2030-01-03",
    calls: 30,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 2,
    failedCalls: 1,
    costMicroUsd: 8_595_678,
  },
  {
    day: "2030-01-09",
    calls: 3,
    callsWithoutPrice: 3,
    callsWithUnknownUsage: 0,
    failedCalls: 1,
    costMicroUsd: 0,
  },
];

export const FAKE_COPIES: CopyUsage[] = [
  {
    copyRef: FAKE_COPY_REF,
    app: "sample-app-preprod",
    attempts: 2,
    calls: 6,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 0,
    failedCalls: 1,
    costMicroUsd: 812_500,
    firstCallAt: "2030-01-03T10:00:00.000Z",
    lastCallAt: "2030-01-03T10:04:00.000Z",
  },
  {
    copyRef: "internal",
    app: "sample-app-preprod",
    attempts: 1,
    calls: 2,
    callsWithoutPrice: 0,
    callsWithUnknownUsage: 0,
    failedCalls: 0,
    costMicroUsd: 2_000,
    firstCallAt: "2030-01-02T09:00:00.000Z",
    lastCallAt: "2030-01-02T09:01:00.000Z",
  },
];

export const FAKE_SUMMARY =
  "Usage in 2030-01 (UTC). Costs in USD; calls without a price are left out of the cost.\nprovider\tmodel\tcalls\n";

/** A call ended on the fake gateway, under its usage record's id. */
export type FakeEndedCall = {
  readonly id: number;
  readonly app: string;
  readonly copyRef: string;
  /** Null: completed without a known cost. */
  readonly costMicroUsd: number | null;
  /** A status of 400 or above, a timeout or a cut: never debited. */
  readonly failed?: boolean;
  readonly endedAt: string;
};

export type FakeGateway = {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly keys: AppKeyListing[];
  readonly signingKeys: AppSigningKeyListing[];
  /** The consumption reports the gateway holds, ids from 1. */
  readonly reports: ConsumptionReportRecord[];
  /** Every batch of debits the admin sent. */
  readonly debits: ConsumptionDebits["debits"][];
  /** The last balances the admin sent. */
  balances: CreditBalances | null;
  /** The client states held, as the gateway keeps them (ADR 0031). */
  clientStates: ClientState[];
  /**
   * What each client's apps spent since its state, in hundredths, as the
   * gateway's live balance counts it; a new state starts it again at 0.
   */
  readonly clientSpentHundredths: Map<number, number>;
  /** Every client state the admin sent, kept or not. */
  readonly sentClientStates: ClientState[];
  /** The most reports a page holds. */
  reportPageSize: number;
  /** The calls ended, by usage record id, oldest first. */
  readonly calls: FakeEndedCall[];
  /** The most usage records a page of ended calls covers. */
  endedCallsPageSize: number;
  /** Answers every request with this status instead, while set. */
  failWith: number | null;
  /** Every price list received, the active one last. */
  readonly priceLists: PriceList[];
  /** The rows every month's usage answers with. */
  monthUsageRows: MonthUsage["rows"];
  /** The alerts the gateway counted since it started (ADR 0040). */
  alerts: GatewayAlerts;
};

export function createFakeGateway(publicKey: string): FakeGateway {
  const verifier = createSignedRequestVerifier(publicKey);
  const keys: AppKeyListing[] = [
    {
      id: 1,
      app: "sample-app-preprod",
      createdAt: "2030-01-01T09:00:00.000Z",
      revokedAt: null,
      limits: DEFAULT_APP_KEY_LIMITS,
      spend: { lastDayMicroUsd: 0, last30DaysMicroUsd: 0 },
    },
  ];
  const app = new Hono();
  const fake: FakeGateway = {
    keys,
    signingKeys: [],
    reports: [],
    debits: [],
    balances: null,
    clientStates: [],
    clientSpentHundredths: new Map(),
    sentClientStates: [],
    reportPageSize: 500,
    calls: [],
    endedCallsPageSize: 5_000,
    failWith: null,
    priceLists: [FAKE_PRICE_LIST],
    monthUsageRows: FAKE_MONTH_USAGE.rows,
    alerts: {
      runId: "fake-gateway-run-0001",
      startedAt: "2030-01-01T09:00:00.000Z",
      counts: [],
    },
    fetch: async (request) => {
      if (fake.failWith !== null) {
        return new Response("down", { status: fake.failWith });
      }
      const check = await verifier.verify(request);
      if (!check.ok) {
        return Response.json(
          { error: { type: "unsigned_request", message: check.reason } },
          { status: 401 },
        );
      }
      const body = new TextDecoder().decode(check.body);
      return app.fetch(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.method === "GET" ? {} : { body }),
        }),
      );
    },
  };
  app.get(INTERNAL_API_PATHS.usageMonths, (c) => c.json(FAKE_USAGE_MONTHS));
  app.get(INTERNAL_API_PATHS.monthUsage, (c) =>
    c.json({
      ...FAKE_MONTH_USAGE,
      month: c.req.query("month") ?? "2030-01",
      rows: fake.monthUsageRows,
    }),
  );
  app.get(INTERNAL_API_PATHS.usageDays, (c) =>
    c.json(c.req.query("month") === "2030-01" ? FAKE_USAGE_DAYS : []),
  );
  app.get(INTERNAL_API_PATHS.copyUsage, (c) => {
    const ref = c.req.query("ref");
    return c.json({
      copies: FAKE_COPIES.filter(
        (copy) => ref === undefined || copy.copyRef.includes(ref),
      ),
      truncated: false,
    });
  });
  app.get(INTERNAL_API_PATHS.usageSummary, (c) =>
    c.body(FAKE_SUMMARY, 200, {
      "content-type": "text/tab-separated-values; charset=utf-8",
    }),
  );
  app.get(INTERNAL_API_PATHS.appKeys, (c) => c.json(keys));
  app.post(INTERNAL_API_PATHS.appKeys, async (c) => {
    const parsed = newAppKeyRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: { type: "invalid_app_name", message: "" } }, 400);
    }
    const id = keys.length + 1;
    keys.push({
      id,
      app: parsed.data.app,
      createdAt: "2030-01-15T09:00:00.000Z",
      revokedAt: null,
      limits: DEFAULT_APP_KEY_LIMITS,
      spend: { lastDayMicroUsd: 0, last30DaysMicroUsd: 0 },
    });
    return c.json(
      { id, app: parsed.data.app, key: `mtr_${"k".repeat(42)}${id}` },
      201,
    );
  });
  app.post("/v1/app-keys/:id/revoke", (c) => {
    const key = keys.find((k) => k.id === Number(c.req.param("id")));
    if (key === undefined || key.revokedAt !== null) {
      return c.json({ error: { type: "unknown_app_key", message: "" } }, 404);
    }
    keys[keys.indexOf(key)] = {
      ...key,
      revokedAt: "2030-01-15T10:00:00.000Z",
      limits: null,
      spend: null,
    };
    return c.json({ id: key.id, revoked: true });
  });
  app.put("/v1/app-keys/:id/limits", async (c) => {
    const key = keys.find((k) => k.id === Number(c.req.param("id")));
    if (key === undefined || key.revokedAt !== null) {
      return c.json({ error: { type: "unknown_app_key", message: "" } }, 404);
    }
    const parsed = appKeyLimitsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: { type: "invalid_limits", message: "" } }, 400);
    }
    keys[keys.indexOf(key)] = { ...key, limits: parsed.data };
    return c.json(parsed.data);
  });
  app.get(INTERNAL_API_PATHS.priceList, (c) => c.json(fake.priceLists.at(-1)));
  app.post(INTERNAL_API_PATHS.priceList, async (c) => {
    const parsed = priceListSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: { type: "invalid_price_list", message: "" } },
        400,
      );
    }
    const held = fake.priceLists.find(
      (list) => list.version === parsed.data.version,
    );
    if (
      held !== undefined &&
      JSON.stringify(held) !== JSON.stringify(parsed.data)
    ) {
      return c.json(
        { error: { type: "price_list_version_taken", message: "" } },
        409,
      );
    }
    fake.priceLists.push(parsed.data);
    return c.json({ version: parsed.data.version });
  });
  app.get(INTERNAL_API_PATHS.consumptionReports, (c) => {
    const after = Number(c.req.query("after") ?? "0");
    const limit = fake.reportPageSize;
    const next = fake.reports.filter((report) => report.id > after);
    return c.json({
      reports: next.slice(0, limit),
      more: next.length > limit,
    });
  });
  app.get(INTERNAL_API_PATHS.endedCalls, (c) => {
    const last = fake.calls.reduce((max, call) => Math.max(max, call.id), 0);
    const query = c.req.query("after");
    if (query === undefined) {
      return c.json({ throughUsageId: last, copies: [], more: false });
    }
    const after = Number(query);
    const next = fake.calls
      .filter((call) => call.id > after)
      .sort((a, b) => a.id - b.id);
    const page = next.slice(0, fake.endedCallsPageSize);
    const copies = new Map<string, CopyCalls>();
    for (const call of page) {
      const key = `${call.app}\n${call.copyRef}`;
      const known = copies.get(key) ?? {
        app: call.app,
        copyRef: call.copyRef,
        completedCalls: 0,
        costMicroUsd: 0,
        completedCallsWithUnknownCost: 0,
        failedCalls: 0,
        lastEndedAt: call.endedAt,
      };
      const completed = call.failed !== true;
      copies.set(key, {
        ...known,
        completedCalls: known.completedCalls + (completed ? 1 : 0),
        costMicroUsd:
          known.costMicroUsd + (completed ? (call.costMicroUsd ?? 0) : 0),
        completedCallsWithUnknownCost:
          known.completedCallsWithUnknownCost +
          (completed && call.costMicroUsd === null ? 1 : 0),
        failedCalls: known.failedCalls + (completed ? 0 : 1),
        // ISO times sort as text.
        lastEndedAt:
          [known.lastEndedAt, call.endedAt].sort()[1] ?? call.endedAt,
      });
    }
    return c.json({
      throughUsageId: page.at(-1)?.id ?? Math.max(after, last),
      copies: [...copies.values()].sort((a, b) =>
        `${a.app}\n${a.copyRef}` < `${b.app}\n${b.copyRef}` ? -1 : 1,
      ),
      more: next.length > page.length,
    });
  });
  app.post(INTERNAL_API_PATHS.consumptionDebits, async (c) => {
    const parsed = consumptionDebitsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: { type: "invalid_debits", message: "" } }, 400);
    }
    fake.debits.push(parsed.data.debits);
    return c.json({ recorded: parsed.data.debits.length, refused: 0 });
  });
  app.post(INTERNAL_API_PATHS.creditBalances, async (c) => {
    const parsed = creditBalancesSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: { type: "invalid_balances", message: "" } }, 400);
    }
    if (fake.balances !== null && fake.balances.asOf >= parsed.data.asOf) {
      return c.json({ error: { type: "stale_balances", message: "" } }, 409);
    }
    fake.balances = parsed.data;
    return c.json({ apps: parsed.data.balances.length });
  });
  app.get(INTERNAL_API_PATHS.clientStates, (c) => c.json(fake.clientStates));
  app.get(INTERNAL_API_PATHS.gatewayAlerts, (c) => c.json(fake.alerts));
  app.get(INTERNAL_API_PATHS.clientLiveBalances, (c) =>
    c.json(
      fake.clientStates.map((state): ClientLiveBalance => {
        const balanceHundredths =
          state.balanceHundredths -
          (fake.clientSpentHundredths.get(state.clientId) ?? 0);
        return {
          clientId: state.clientId,
          version: state.version,
          balanceHundredths,
          thresholdHundredths: state.blockingThresholdHundredths,
          blocked: balanceHundredths < state.blockingThresholdHundredths,
          asOf: "2030-01-15T12:00:00.000Z",
        };
      }),
    ),
  );
  app.post(INTERNAL_API_PATHS.clientStates, async (c) => {
    const parsed = clientStateSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: { type: "invalid_client_state", message: "" } },
        400,
      );
    }
    const state = parsed.data;
    fake.sentClientStates.push(state);
    // The gateway's defaults: a floor of −50 credits, a step of 1 000.
    if (state.blockingThresholdHundredths < -5_000) {
      return c.json(
        { error: { type: "threshold_under_floor", message: "" } },
        422,
      );
    }
    const held =
      fake.clientStates.find((h) => h.clientId === state.clientId) ?? null;
    if (held !== null && state.version <= held.version) {
      return c.json(
        { error: { type: "stale_client_state", message: "" }, held },
        409,
      );
    }
    if (state.version - (held?.version ?? 0) > 1_000) {
      return c.json(
        { error: { type: "version_step_too_large", message: "" }, held },
        409,
      );
    }
    fake.clientSpentHundredths.delete(state.clientId);
    fake.clientStates = [
      ...fake.clientStates.filter((h) => h.clientId !== state.clientId),
      state,
    ].sort((a, b) => a.clientId - b.clientId);
    return c.json({ clientId: state.clientId, version: state.version });
  });
  app.get(INTERNAL_API_PATHS.appSigningKeys, (c) => c.json(fake.signingKeys));
  app.post(INTERNAL_API_PATHS.appSigningKeys, async (c) => {
    const parsed = newAppSigningKeyRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: { type: "invalid_signing_key", message: "" } },
        400,
      );
    }
    const id = fake.signingKeys.length + 1;
    fake.signingKeys.push({
      id,
      app: parsed.data.app,
      publicKey: parsed.data.publicKey,
      createdAt: "2030-01-15T09:00:00.000Z",
      revokedAt: null,
    });
    return c.json({ id, app: parsed.data.app }, 201);
  });
  app.post("/v1/app-signing-keys/:id/revoke", (c) => {
    const key = fake.signingKeys.find(
      (k) => k.id === Number(c.req.param("id")),
    );
    if (key === undefined || key.revokedAt !== null) {
      return c.json(
        { error: { type: "unknown_signing_key", message: "" } },
        404,
      );
    }
    fake.signingKeys[fake.signingKeys.indexOf(key)] = {
      ...key,
      revokedAt: "2030-01-15T10:00:00.000Z",
    };
    return c.json({ id: key.id, revoked: true });
  });
  return fake;
}

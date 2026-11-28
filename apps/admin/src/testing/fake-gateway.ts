import {
  type AppKeyListing,
  type CopyUsage,
  createSignedRequestVerifier,
  INTERNAL_API_PATHS,
  type MonthUsage,
  newAppKeyRequestSchema,
  type PriceList,
  priceListSchema,
  type UsageMonth,
} from "@metered/protocol";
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

export type FakeGateway = {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly keys: AppKeyListing[];
  /** Answers every request with this status instead, while set. */
  failWith: number | null;
};

export function createFakeGateway(publicKey: string): FakeGateway {
  const verifier = createSignedRequestVerifier(publicKey);
  const keys: AppKeyListing[] = [
    {
      id: 1,
      app: "sample-app-preprod",
      createdAt: "2030-01-01T09:00:00.000Z",
      revokedAt: null,
    },
  ];
  const app = new Hono();
  const fake: FakeGateway = {
    keys,
    failWith: null,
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
    c.json({ ...FAKE_MONTH_USAGE, month: c.req.query("month") ?? "2030-01" }),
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
    keys[keys.indexOf(key)] = { ...key, revokedAt: "2030-01-15T10:00:00.000Z" };
    return c.json({ id: key.id, revoked: true });
  });
  app.get(INTERNAL_API_PATHS.priceList, (c) => c.json(FAKE_PRICE_LIST));
  return fake;
}

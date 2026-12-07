import { describe, expect, it } from "vitest";
import {
  appKeyLimitsSchema,
  appNameSchema,
  clientLiveBalancesSchema,
  clientStateSchema,
  DEFAULT_APP_KEY_LIMITS,
  endedCallsPageSchema,
  gatewayAlertsSchema,
  INTERNAL_API_PATHS,
} from "./internal-api.ts";

describe("app names", () => {
  it("accepts a lowercase slug", () => {
    expect(appNameSchema.safeParse("sample-app-preprod").success).toBe(true);
  });

  it("reserves admin, the admin's key id", () => {
    expect(appNameSchema.safeParse("admin").success).toBe(false);
    expect(appNameSchema.safeParse("admin-tools").success).toBe(true);
  });
});

describe("app key limits", () => {
  it("accepts the defaults: every operation, every priced model", () => {
    expect(appKeyLimitsSchema.parse(DEFAULT_APP_KEY_LIMITS)).toEqual({
      safetyCapPerDayMicroUsd: 20_000_000,
      safetyCapPer30DaysMicroUsd: 200_000_000,
      reservedCostPerCallMicroUsd: 1_000_000,
      operations: null,
      models: null,
      allowUnpricedModels: false,
    });
  });

  it("names operations and models with their provider", () => {
    const limits = {
      ...DEFAULT_APP_KEY_LIMITS,
      operations: ["openai/responses", "gemini/streamGenerateContent"],
      models: ["openai/example-model", "mistral/example-ocr-model"],
    };
    expect(appKeyLimitsSchema.safeParse(limits).success).toBe(true);
    for (const wrong of [
      { ...limits, operations: ["responses"] },
      { ...limits, operations: ["openai/files"] },
      { ...limits, models: ["example-model"] },
      { ...limits, models: ["other/example-model"] },
    ]) {
      expect(appKeyLimitsSchema.safeParse(wrong).success).toBe(false);
    }
  });

  it("refuses a cap of zero, a fraction of a micro-dollar, or a day above the 30 days", () => {
    for (const wrong of [
      { ...DEFAULT_APP_KEY_LIMITS, safetyCapPerDayMicroUsd: 0 },
      { ...DEFAULT_APP_KEY_LIMITS, safetyCapPerDayMicroUsd: 1.5 },
      {
        ...DEFAULT_APP_KEY_LIMITS,
        safetyCapPerDayMicroUsd: 300_000_000,
        safetyCapPer30DaysMicroUsd: 200_000_000,
      },
      { ...DEFAULT_APP_KEY_LIMITS, reservedCostPerCallMicroUsd: 30_000_000 },
    ]) {
      expect(appKeyLimitsSchema.safeParse(wrong).success).toBe(false);
    }
  });
});

describe("client live balances", () => {
  const live = {
    clientId: 1,
    version: 3,
    balanceHundredths: -120,
    thresholdHundredths: -500,
    blocked: false,
    asOf: "2030-01-15T12:00:00.000Z",
  };

  it("holds each client's live balance, threshold and blocked state, numbers only", () => {
    expect(INTERNAL_API_PATHS.clientLiveBalances).toBe(
      "/v1/client-live-balances",
    );
    expect(clientLiveBalancesSchema.parse([live])).toEqual([live]);
    for (const wrong of [
      { ...live, balanceHundredths: 1.5 },
      { ...live, version: 0 },
      { ...live, asOf: "yesterday" },
      { ...live, name: "Atelier Exemple" },
    ]) {
      expect(clientLiveBalancesSchema.safeParse([wrong]).success).toBe(false);
    }
  });
});

describe("ended calls", () => {
  const copy = {
    app: "sample-app-prod",
    copyRef: "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c",
    completedCalls: 3,
    costMicroUsd: 41_000,
    completedCallsWithUnknownCost: 0,
    failedCalls: 1,
    lastEndedAt: "2030-01-15T12:00:00.000Z",
  };

  it("holds, per app and copy ref, the calls ended after a usage record: counters, cost and a time, never content", () => {
    expect(INTERNAL_API_PATHS.endedCalls).toBe("/v1/usage/ended-calls");
    const page = {
      throughUsageId: 1_893_000_000_000_042,
      copies: [copy, { ...copy, copyRef: "internal" }],
      more: false,
    };
    expect(endedCallsPageSchema.parse(page)).toEqual(page);
    for (const wrong of [
      { ...copy, copyRef: "not a ref" },
      { ...copy, costMicroUsd: 1.5 },
      { ...copy, failedCalls: -1 },
      { ...copy, model: "example-openai-text-model" },
    ]) {
      expect(
        endedCallsPageSchema.safeParse({ ...page, copies: [wrong] }).success,
      ).toBe(false);
    }
  });
});

describe("client states", () => {
  const state = {
    clientId: 1,
    version: 4,
    balanceHundredths: 9_500,
    blockingThresholdHundredths: -500,
    rateHundredthsPerMillionUsd: 400_000_000,
    apps: ["sample-app-prod"],
  };

  it("may name the last usage record whose calls its balance has debited, a whole number", () => {
    expect(clientStateSchema.parse(state)).toEqual(state);
    const debited = { ...state, debitedThroughUsageId: 1_893_000_000_000_042 };
    expect(clientStateSchema.parse(debited)).toEqual(debited);
    for (const wrong of [-1, 1.5, "42"]) {
      expect(
        clientStateSchema.safeParse({ ...state, debitedThroughUsageId: wrong })
          .success,
      ).toBe(false);
    }
  });
});

describe("gateway alerts", () => {
  const alerts = {
    runId: "Qm9vdC1ydW4taWQtMDAwMQ",
    startedAt: "2030-01-15T08:00:00.000Z",
    counts: [
      {
        kind: "safety_cap_reached",
        app: "sample-app-prod",
        keyId: 3,
        window: "24h",
        count: 4,
      },
      {
        kind: "usage_unknown",
        provider: "openai",
        operation: "responses",
        model: "example-model",
        outcome: "aborted",
        count: 1,
      },
      { kind: "price_missing", provider: "mistral", model: null, count: 2 },
      {
        kind: "calls_interrupted",
        oldestStartedAt: "2030-01-15T07:59:00.000Z",
        count: 3,
      },
      { kind: "call_refused", reason: "invalid_app_key", count: 60 },
    ],
  };

  it("counts each kind of alert under its codes, refs and model, nothing else", () => {
    expect(gatewayAlertsSchema.parse(alerts)).toEqual(alerts);
    const withText = {
      ...alerts,
      counts: [{ ...alerts.counts[2], model: "a model with a sentence" }],
    };
    expect(gatewayAlertsSchema.safeParse(withText).success).toBe(false);
    const withExtra = {
      ...alerts,
      counts: [{ ...alerts.counts[4], copyRef: "copy-ref-0001" }],
    };
    expect(gatewayAlertsSchema.safeParse(withExtra).success).toBe(false);
  });

  it("is read at its own path", () => {
    expect(INTERNAL_API_PATHS.gatewayAlerts).toBe("/v1/alerts");
  });
});

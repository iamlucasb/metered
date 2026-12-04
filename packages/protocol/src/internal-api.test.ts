import { describe, expect, it } from "vitest";
import {
  appKeyLimitsSchema,
  appNameSchema,
  clientLiveBalancesSchema,
  DEFAULT_APP_KEY_LIMITS,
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

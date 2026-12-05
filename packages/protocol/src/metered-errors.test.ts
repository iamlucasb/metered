import { describe, expect, it } from "vitest";
import {
  METERED_ERROR_STATUS,
  meteredErrorSchema,
  readMeteredError,
} from "./metered-errors.ts";

const creditsExhausted = {
  error: {
    type: "credits_exhausted",
    message: "The client's credits are exhausted.",
    balanceHundredths: -510,
    thresholdHundredths: -500,
    version: 42,
  },
};

const safetyCap = {
  error: {
    type: "safety_cap_reached",
    message: "This app key reached its safety cap.",
  },
};

describe("METERED_ERROR_STATUS", () => {
  it("gives the status of the new refusals", () => {
    expect(METERED_ERROR_STATUS.credits_exhausted).toBe(402);
    expect(METERED_ERROR_STATUS.balance_unknown).toBe(503);
    expect(METERED_ERROR_STATUS.app_not_attached).toBe(403);
  });

  it("refuses a region the gateway does not serve with a 400, which a retry does not change", () => {
    expect(METERED_ERROR_STATUS.region_not_served).toBe(400);
  });

  it("gives the status of the refusals the gateway already answers", () => {
    expect(METERED_ERROR_STATUS).toMatchObject({
      invalid_app_key: 401,
      unsigned_request: 401,
      operation_not_allowed: 403,
      model_not_allowed: 403,
      model_not_priced: 403,
      too_many_concurrent_calls: 429,
      safety_cap_reached: 429,
      provider_unreachable: 502,
      provider_timeout: 504,
      idempotency_key_reused: 409,
      attempt_without_calls: 422,
    });
  });
});

describe("meteredErrorSchema", () => {
  it("reads a refusal for exhausted credits, with its numbers", () => {
    expect(meteredErrorSchema.parse(creditsExhausted)).toEqual(
      creditsExhausted,
    );
  });

  it("reads any other refusal, with a type and a message only", () => {
    expect(meteredErrorSchema.parse(safetyCap)).toEqual(safetyCap);
  });

  it.each([
    [
      "credits exhausted without its numbers",
      {
        error: {
          type: "credits_exhausted",
          message: "The client's credits are exhausted.",
        },
      },
    ],
    [
      "numbers on another refusal",
      { error: { ...safetyCap.error, balanceHundredths: 100 } },
    ],
    [
      "a decimal amount",
      { error: { ...creditsExhausted.error, balanceHundredths: -5.1 } },
    ],
    [
      "anything else, such as content",
      { error: { ...safetyCap.error, prompt: "Summarise this essay" } },
    ],
    [
      "a provider's error type",
      { error: { type: "invalid_request_error", message: "Bad request." } },
    ],
  ])("refuses %s", (_, body) => {
    expect(meteredErrorSchema.safeParse(body).success).toBe(false);
  });
});

describe("readMeteredError", () => {
  it("reads an error the gateway produced, named by its header", () => {
    expect(
      readMeteredError(
        402,
        new Headers({ "X-Metered-Error": "credits_exhausted" }),
        creditsExhausted,
      ),
    ).toEqual(creditsExhausted.error);
  });

  it("finds none in a provider's error, which lacks the header", () => {
    expect(readMeteredError(429, new Headers(), safetyCap)).toBeNull();
  });

  it("finds none when the header, the body and the status disagree", () => {
    const header = new Headers({ "X-Metered-Error": "safety_cap_reached" });
    expect(readMeteredError(429, header, creditsExhausted)).toBeNull();
    expect(readMeteredError(402, header, safetyCap)).toBeNull();
    expect(readMeteredError(429, header, { error: "busy" })).toBeNull();
  });
});

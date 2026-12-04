import { describe, expect, it } from "vitest";
import {
  CONSUMPTION_API_PATHS,
  createSignedRequestVerifier,
  creditBalanceSchema,
  generateRequestSigningKeys,
  METERED_ERROR_STATUS,
  METERED_HEADERS,
  readBalanceHeaders,
  readMeteredError,
  readRequestSigner,
} from "./index.ts";

// What a consuming app does with this package alone: sign its requests to
// the gateway, read its client's balance, and tell metered's errors apart.

const AT = Date.UTC(2030, 0, 15, 10, 30, 0);
const app = "sample-app-prod";

describe("the protocol package, for a consuming app", () => {
  it("signs a balance request the gateway accepts as the app's", async () => {
    const { privateKey, publicKey } = generateRequestSigningKeys();
    const url = `http://gateway.example:8081${CONSUMPTION_API_PATHS.balance}`;
    const headers = readRequestSigner(privateKey, app).sign(
      { method: "GET", url, body: new Uint8Array() },
      AT,
    );
    const gateway = createSignedRequestVerifier(
      (keyId) => (keyId === app ? [publicKey] : []),
      { now: () => AT },
    );
    expect(await gateway.verify(new Request(url, { headers }))).toMatchObject({
      ok: true,
      keyId: app,
    });
  });

  it("reads the balance, from /v1/balance or a relayed response's headers", () => {
    const body = {
      app,
      balanceHundredths: 12345,
      lowBalanceThresholdHundredths: 5000,
      asOf: "2030-01-15T10:30:00.000Z",
      pendingReports: 0,
      thresholdHundredths: -500,
      version: 7,
      blocked: false,
    };
    expect(creditBalanceSchema.parse(body)).toEqual(body);
    const headers = new Headers({
      [METERED_HEADERS.balance]: "12345",
      [METERED_HEADERS.threshold]: "-500",
      [METERED_HEADERS.version]: "7",
      [METERED_HEADERS.asOf]: "2030-01-15T10:30:00.000Z",
    });
    expect(readBalanceHeaders(headers)?.balanceHundredths).toBe(12345);
  });

  it("tells a refusal for exhausted credits from a provider's error", () => {
    const body = {
      error: {
        type: "credits_exhausted",
        message: "The client's credits are exhausted.",
        balanceHundredths: -510,
        thresholdHundredths: -500,
        version: 7,
      },
    };
    const status = METERED_ERROR_STATUS.credits_exhausted;
    const metered = new Headers({
      [METERED_HEADERS.error]: "credits_exhausted",
      [METERED_HEADERS.requestId]: "req-0001",
    });
    expect(readMeteredError(status, metered, body)).toEqual(body.error);
    expect(readMeteredError(status, new Headers(), body)).toBeNull();
  });
});

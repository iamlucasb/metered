import {
  generateRequestSigningKeys,
  readRequestSigner,
} from "@metered/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createGatewayClient,
  type GatewayClient,
  GatewayUnavailableError,
} from "./gateway-client";
import {
  createFakeGateway,
  FAKE_MONTH_USAGE,
  FAKE_PRICE_LIST,
  FAKE_SUMMARY,
  type FakeGateway,
} from "./testing/fake-gateway";

const keys = generateRequestSigningKeys();

let gateway: FakeGateway;
let client: GatewayClient;

beforeEach(() => {
  gateway = createFakeGateway(keys.publicKey);
  client = createGatewayClient({
    baseUrl: "http://gateway.example:8081",
    signer: readRequestSigner(keys.privateKey),
    fetch: gateway.fetch,
  });
});

describe("gateway client", () => {
  it("reads a month's usage with signed requests", async () => {
    expect(await client.monthUsage("2030-01")).toEqual(FAKE_MONTH_USAGE);
  });

  it("reads the price list", async () => {
    expect(await client.priceList()).toEqual(FAKE_PRICE_LIST);
  });

  it("reads the monthly summary as text", async () => {
    expect(await client.usageSummary("2030-01")).toBe(FAKE_SUMMARY);
  });

  it("searches copies by part of their ref", async () => {
    const list = await client.copyUsage({ ref: "6d4a1e9" });
    expect(list.copies.map((copy) => copy.app)).toEqual(["sample-app-preprod"]);
  });

  it("creates a key and returns it once", async () => {
    const created = await client.createAppKey("sample-app-prod");
    expect(created).toMatchObject({ id: 2, app: "sample-app-prod" });
    expect(created.key).toMatch(/^mtr_/);
    expect((await client.appKeys()).map((key) => key.app)).toEqual([
      "sample-app-preprod",
      "sample-app-prod",
    ]);
  });

  it("revokes a key, and says when no active key has the id", async () => {
    expect(await client.revokeAppKey(1)).toBe(true);
    expect(await client.revokeAppKey(1)).toBe(false);
  });

  it("is refused when its signing key is not the one the gateway knows", async () => {
    const stranger = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(generateRequestSigningKeys().privateKey),
      fetch: gateway.fetch,
    });
    await expect(stranger.appKeys()).rejects.toThrow(GatewayUnavailableError);
  });

  it("reports a gateway that is down or unreachable", async () => {
    gateway.failWith = 502;
    await expect(client.usageMonths()).rejects.toThrow(GatewayUnavailableError);
    const unreachable = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(unreachable.usageMonths()).rejects.toThrow(
      GatewayUnavailableError,
    );
  });

  it("refuses an answer that does not match the contract", async () => {
    const odd = createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      fetch: async () => Response.json([{ month: "January" }]),
    });
    await expect(odd.usageMonths()).rejects.toThrow(GatewayUnavailableError);
  });
});

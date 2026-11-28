import { generateRequestSigningKeys } from "@metered/protocol";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const { privateKey } = generateRequestSigningKeys();

const minimal = {
  DATA_DIR: "/data",
  ADMIN_ORIGIN: "https://admin.example.test",
  GATEWAY_INTERNAL_URL: "http://gateway:8081",
  ADMIN_SIGNING_KEY: privateKey,
};

describe("loadConfig", () => {
  it("fills the defaults", () => {
    expect(loadConfig(minimal)).toEqual({
      port: 8090,
      host: "0.0.0.0",
      dataDir: "/data",
      origin: "https://admin.example.test",
      gatewayUrl: "http://gateway:8081",
      signingKey: privateKey,
    });
  });

  it("keeps the origin alone, without a path or a trailing slash", () => {
    expect(
      loadConfig({ ...minimal, ADMIN_ORIGIN: "https://admin.example.test/" })
        .origin,
    ).toBe("https://admin.example.test");
    expect(() =>
      loadConfig({ ...minimal, ADMIN_ORIGIN: "https://admin.example.test/x" }),
    ).toThrow("ADMIN_ORIGIN");
  });

  it("allows plain http only on this machine, for development", () => {
    expect(
      loadConfig({ ...minimal, ADMIN_ORIGIN: "http://localhost:4311" }).origin,
    ).toBe("http://localhost:4311");
    expect(() =>
      loadConfig({ ...minimal, ADMIN_ORIGIN: "http://admin.example.test" }),
    ).toThrow("ADMIN_ORIGIN");
  });

  it("refuses a signing key that is not one, without echoing it", () => {
    let message = "";
    try {
      loadConfig({ ...minimal, ADMIN_SIGNING_KEY: "do-not-echo-me" });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("ADMIN_SIGNING_KEY");
    expect(message).not.toContain("do-not-echo-me");
  });

  it("names a missing variable", () => {
    const { GATEWAY_INTERNAL_URL: _url, ...missing } = minimal;
    expect(() => loadConfig(missing)).toThrow("GATEWAY_INTERNAL_URL");
  });
});

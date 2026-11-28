import { generateRequestSigningKeys } from "@metered/protocol";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const serviceAccount = JSON.stringify({
  type: "service_account",
  project_id: "sample-project",
  private_key_id: "0000",
  private_key: "not-a-real-key",
  client_email: "gateway@sample-project.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
});

const minimal = {
  DATA_DIR: "/data",
  PRICE_LIST_PATH: "/config/price-list.json",
  OPENAI_API_KEY: "sk-test-openai",
};

describe("loadConfig", () => {
  it("fills the defaults", () => {
    const config = loadConfig(minimal);
    expect(config).toMatchObject({
      port: 8080,
      dataDir: "/data",
      priceListPath: "/config/price-list.json",
      upstreamTimeoutMs: 360_000,
      maxBodyBytes: 64 * 1024 * 1024,
      maxConcurrentCallsPerKey: 32,
      openai: { baseUrl: "https://api.openai.com/v1" },
      mistral: null,
      vertex: null,
    });
  });

  it("sets up Vertex AI from the service account, in the eu multi-region", () => {
    const config = loadConfig({
      ...minimal,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
    });
    expect(config.vertex).toMatchObject({
      project: "sample-project",
      location: "eu",
      apiVersion: "v1beta1",
      baseUrl: "https://aiplatform.eu.rep.googleapis.com",
      account: {
        client_email: "gateway@sample-project.iam.gserviceaccount.com",
      },
    });
  });

  it.each([
    ["us", "https://aiplatform.us.rep.googleapis.com"],
    ["global", "https://aiplatform.googleapis.com"],
    ["europe-west4", "https://europe-west4-aiplatform.googleapis.com"],
  ])("computes the Vertex AI address of %s", (location, baseUrl) => {
    const config = loadConfig({
      ...minimal,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
      VERTEX_LOCATION: location,
    });
    expect(config.vertex?.baseUrl).toBe(baseUrl);
  });

  it("refuses to start without any provider", () => {
    const { OPENAI_API_KEY: _key, ...none } = minimal;
    expect(() => loadConfig(none)).toThrow("at least one provider");
  });

  it("names a missing variable", () => {
    const { DATA_DIR: _dir, ...missing } = minimal;
    expect(() => loadConfig(missing)).toThrow("DATA_DIR");
  });

  it("refuses a service account that is not one, without echoing it", () => {
    const secret = JSON.stringify({ private_key: "do-not-echo-me" });
    let message = "";
    try {
      loadConfig({ ...minimal, GOOGLE_SERVICE_ACCOUNT_JSON: secret });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("GOOGLE_SERVICE_ACCOUNT_JSON");
    expect(message).not.toContain("do-not-echo-me");
  });

  it("refuses a malformed service account JSON, without echoing it", () => {
    let message = "";
    try {
      loadConfig({ ...minimal, GOOGLE_SERVICE_ACCOUNT_JSON: "{do-not-echo" });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("GOOGLE_SERVICE_ACCOUNT_JSON");
    expect(message).not.toContain("do-not-echo");
  });

  it("treats an empty variable as absent", () => {
    expect(loadConfig({ ...minimal, MISTRAL_API_KEY: "" }).mistral).toBeNull();
  });

  it("serves no internal API without the admin's public key", () => {
    expect(loadConfig(minimal).internalApi).toBeNull();
  });

  it("serves the internal API on its own port with the admin's public key", () => {
    const { publicKey } = generateRequestSigningKeys();
    expect(
      loadConfig({ ...minimal, ADMIN_PUBLIC_KEY: publicKey }).internalApi,
    ).toEqual({ port: 8081, host: null, adminPublicKey: publicKey });
    expect(
      loadConfig({
        ...minimal,
        ADMIN_PUBLIC_KEY: publicKey,
        INTERNAL_PORT: "9001",
      }).internalApi?.port,
    ).toBe(9001);
  });

  it("binds the internal API to the address of a host name when asked", () => {
    const { publicKey } = generateRequestSigningKeys();
    expect(
      loadConfig({
        ...minimal,
        ADMIN_PUBLIC_KEY: publicKey,
        INTERNAL_HOST: "metered-gateway-internal",
      }).internalApi?.host,
    ).toBe("metered-gateway-internal");
  });

  it("refuses an admin public key that is not one, without echoing it", () => {
    let message = "";
    try {
      loadConfig({ ...minimal, ADMIN_PUBLIC_KEY: "do-not-echo-me" });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("ADMIN_PUBLIC_KEY");
    expect(message).not.toContain("do-not-echo-me");
  });

  it("refuses the same port for the relay and the internal API", () => {
    const { publicKey } = generateRequestSigningKeys();
    expect(() =>
      loadConfig({
        ...minimal,
        ADMIN_PUBLIC_KEY: publicKey,
        INTERNAL_PORT: "8080",
      }),
    ).toThrow("INTERNAL_PORT");
  });

  it("refuses a Vertex location that could change the address", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
        VERTEX_LOCATION: "evil.example/x",
      }),
    ).toThrow("VERTEX_LOCATION");
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateRequestSigningKeys } from "@iamlucasb/metered-protocol";
import { afterAll, describe, expect, it } from "vitest";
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
      maxBodyBytes: 16 * 1024 * 1024,
      maxConcurrentCallsPerKey: 8,
      maxBytesInFlight: 256 * 1024 * 1024,
      openai: { baseUrl: "https://api.openai.com/v1" },
      mistral: null,
      vertex: null,
    });
  });

  it("bounds the bytes in flight of the whole gateway, never under one body", () => {
    expect(
      loadConfig({
        ...minimal,
        MAX_BODY_BYTES: "1048576",
        MAX_BYTES_IN_FLIGHT: "4194304",
      }).maxBytesInFlight,
    ).toBe(4_194_304);
    expect(() =>
      loadConfig({
        ...minimal,
        MAX_BODY_BYTES: "2048",
        MAX_BYTES_IN_FLIGHT: "1024",
      }),
    ).toThrow("MAX_BYTES_IN_FLIGHT: at least MAX_BODY_BYTES");
  });

  it("keeps client states above a threshold floor of −50 credits and within a version step of 1 000, by default", () => {
    expect(loadConfig(minimal).clientStateRules).toEqual({
      thresholdFloorHundredths: -5_000,
      maxVersionStep: 1_000,
    });
    expect(
      loadConfig({
        ...minimal,
        THRESHOLD_FLOOR_CREDITS: "-20",
        MAX_CLIENT_STATE_VERSION_STEP: "50",
      }).clientStateRules,
    ).toEqual({ thresholdFloorHundredths: -2_000, maxVersionStep: 50 });
    expect(() =>
      loadConfig({ ...minimal, THRESHOLD_FLOOR_CREDITS: "-1.5" }),
    ).toThrow("THRESHOLD_FLOOR_CREDITS");
    expect(() =>
      loadConfig({ ...minimal, MAX_CLIENT_STATE_VERSION_STEP: "0" }),
    ).toThrow("MAX_CLIENT_STATE_VERSION_STEP");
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

  it.each([
    ["eu", "https://aiplatform.eu.rep.googleapis.com"],
    ["europe-west1", "https://europe-west1-aiplatform.googleapis.com"],
  ])(
    "serves the eu region at VERTEX_LOCATION %s, an EU location, without a region table",
    (location, baseUrl) => {
      const config = loadConfig({
        ...minimal,
        GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
        VERTEX_LOCATION: location,
      });
      expect(config.vertex?.regions).toEqual(
        new Map([["eu", { location, baseUrl }]]),
      );
    },
  );

  // Google Cloud's regions in EU member states (Vertex AI and Compute
  // Engine locations pages, read on 2026-12-05).
  it.each([
    "europe-west1",
    "europe-west3",
    "europe-west4",
    "europe-west8",
    "europe-west9",
    "europe-west10",
    "europe-west12",
    "europe-north1",
    "europe-north2",
    "europe-central2",
    "europe-southwest1",
  ])("counts %s, in an EU member state, as in the EU", (location) => {
    const config = loadConfig({
      ...minimal,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
      VERTEX_LOCATION: location,
    });
    expect(config.vertex?.regions.get("eu")?.location).toBe(location);
  });

  it.each([
    ["us", "us"],
    ["global", "global"],
    ["us-central1", "us-central1"],
    ["europe", "europe"],
    ["London", "europe-west2"],
    ["Zurich", "europe-west6"],
    ["a europe-* location not known yet", "europe-west99"],
  ])(
    "serves no region at VERTEX_LOCATION %s, not in the EU list, without a region table",
    (_, location) => {
      const config = loadConfig({
        ...minimal,
        GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
        VERTEX_LOCATION: location,
      });
      expect(config.vertex?.regions).toEqual(new Map());
    },
  );

  it("serves the regions of VERTEX_REGION_LOCATIONS, and those only", () => {
    const config = loadConfig({
      ...minimal,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
      VERTEX_REGION_LOCATIONS: " eu=europe-west1 , us=us-central1",
    });
    expect(config.vertex?.regions).toEqual(
      new Map([
        [
          "eu",
          {
            location: "europe-west1",
            baseUrl: "https://europe-west1-aiplatform.googleapis.com",
          },
        ],
        [
          "us",
          {
            location: "us-central1",
            baseUrl: "https://us-central1-aiplatform.googleapis.com",
          },
        ],
      ]),
    );
    expect(
      loadConfig({
        ...minimal,
        GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
        VERTEX_LOCATION: "eu",
        VERTEX_REGION_LOCATIONS: "us=us-central1",
      }).vertex?.regions.has("eu"),
    ).toBe(false);
  });

  it("sends every region to VERTEX_BASE_URL when it is set, each at its location", () => {
    const config = loadConfig({
      ...minimal,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
      VERTEX_BASE_URL: "http://127.0.0.1:4313/vertex/",
      VERTEX_REGION_LOCATIONS: "eu=europe-west4,us=us",
    });
    expect(config.vertex?.regions).toEqual(
      new Map([
        [
          "eu",
          {
            location: "europe-west4",
            baseUrl: "http://127.0.0.1:4313/vertex",
          },
        ],
        ["us", { location: "us", baseUrl: "http://127.0.0.1:4313/vertex" }],
      ]),
    );
  });

  it("refuses to start when the eu region points outside the EU", () => {
    for (const location of [
      "us-central1",
      "global",
      "us",
      "europe-west2",
      "europe-west6",
      "europe-west99",
    ]) {
      expect(() =>
        loadConfig({
          ...minimal,
          GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
          VERTEX_REGION_LOCATIONS: `eu=${location}`,
        }),
      ).toThrow(
        "VERTEX_REGION_LOCATIONS: eu must be eu or a Vertex AI location in an EU member state",
      );
    }
  });

  it.each([
    ["no location", "eu"],
    ["an empty entry", "eu=europe-west1,"],
    ["a label in capitals", "EU=europe-west1"],
    ["a location that could change the address", "eu=europe-west1.example/x"],
    ["a region twice", "eu=europe-west1,eu=europe-west4"],
  ])("refuses a region table with %s", (_, table) => {
    expect(() =>
      loadConfig({
        ...minimal,
        GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
        VERTEX_REGION_LOCATIONS: table,
      }),
    ).toThrow("VERTEX_REGION_LOCATIONS");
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
    ).toEqual({ port: 8081, host: null, adminPublicKeys: [publicKey] });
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

  it("accepts two admin public keys during a rotation, and no more", () => {
    const [first, second, third] = [1, 2, 3].map(
      () => generateRequestSigningKeys().publicKey,
    );
    expect(
      loadConfig({ ...minimal, ADMIN_PUBLIC_KEY: `${first},${second}` })
        .internalApi?.adminPublicKeys,
    ).toEqual([first, second]);
    expect(() =>
      loadConfig({
        ...minimal,
        ADMIN_PUBLIC_KEY: `${first},${second},${third}`,
      }),
    ).toThrow("ADMIN_PUBLIC_KEY");
  });
});

describe("loadConfig, secrets from files", () => {
  const dir = mkdtempSync(join(tmpdir(), "metered-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function secretFile(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  }

  it("reads each provider secret from the file its _FILE variable names, without the final newline", () => {
    const { OPENAI_API_KEY: _key, ...withoutKey } = minimal;
    const config = loadConfig({
      ...withoutKey,
      OPENAI_API_KEY_FILE: secretFile("openai", "sk-test-from-file\n"),
      MISTRAL_API_KEY_FILE: secretFile("mistral", "test-mistral-from-file"),
      GOOGLE_SERVICE_ACCOUNT_JSON_FILE: secretFile("account", serviceAccount),
    });
    expect(config.openai?.apiKey).toBe("sk-test-from-file");
    expect(config.mistral?.apiKey).toBe("test-mistral-from-file");
    expect(config.vertex?.project).toBe("sample-project");
  });

  it("refuses a secret set both ways", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        OPENAI_API_KEY_FILE: secretFile("both", "sk-test-other"),
      }),
    ).toThrow("OPENAI_API_KEY and OPENAI_API_KEY_FILE");
  });

  it("names the variable of a file it cannot read, never the path or a value", () => {
    const path = join(dir, "missing-do-not-echo");
    let message = "";
    try {
      loadConfig({ ...minimal, MISTRAL_API_KEY_FILE: path });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("MISTRAL_API_KEY_FILE: not readable");
    expect(message).not.toContain("do-not-echo");
  });

  it("refuses an empty secret file", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        MISTRAL_API_KEY_FILE: secretFile("empty", "\n"),
      }),
    ).toThrow("MISTRAL_API_KEY_FILE: empty");
  });
});

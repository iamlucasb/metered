import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateRequestSigningKeys } from "@iamlucasb/metered-protocol";
import { afterAll, describe, expect, it } from "vitest";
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
      mail: null,
      maxMovementHundredths: 1_000_000,
      thresholdFloorHundredths: -5_000,
      modelsDev: {
        rawBaseUrl: "https://raw.githubusercontent.com",
        apiBaseUrl: "https://api.github.com",
      },
      exchangeRate: {
        ecbUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        maxChangePercent: 10,
        staleAfterDays: 3,
      },
      timeZone: "Europe/Paris",
    });
  });

  it("reads the ECB's file from a local copy only on this machine, for development and tests", () => {
    expect(
      loadConfig({
        ...minimal,
        ECB_RATES_URL: "http://127.0.0.1:4317/eurofxref-daily.xml",
      }).exchangeRate.ecbUrl,
    ).toBe("http://127.0.0.1:4317/eurofxref-daily.xml");
    expect(() =>
      loadConfig({
        ...minimal,
        ECB_RATES_URL: "https://rates.example.test/eurofxref-daily.xml",
      }),
    ).toThrow("ECB_RATES_URL");
  });

  it("reads the largest daily move of the rate and the days before it is stale", () => {
    expect(
      loadConfig({
        ...minimal,
        EXCHANGE_RATE_MAX_CHANGE_PERCENT: "5",
        EXCHANGE_RATE_STALE_DAYS: "7",
      }).exchangeRate,
    ).toMatchObject({ maxChangePercent: 5, staleAfterDays: 7 });
    for (const value of ["0", "101", "2.5"]) {
      expect(() =>
        loadConfig({ ...minimal, EXCHANGE_RATE_MAX_CHANGE_PERCENT: value }),
      ).toThrow("EXCHANGE_RATE_MAX_CHANGE_PERCENT");
    }
    for (const value of ["0", "366", "1.5"]) {
      expect(() =>
        loadConfig({ ...minimal, EXCHANGE_RATE_STALE_DAYS: value }),
      ).toThrow("EXCHANGE_RATE_STALE_DAYS");
    }
  });

  it("reads the floor of the blocking thresholds, in whole credits", () => {
    expect(
      loadConfig({ ...minimal, THRESHOLD_FLOOR_CREDITS: "-20" })
        .thresholdFloorHundredths,
    ).toBe(-2_000);
    expect(() =>
      loadConfig({ ...minimal, THRESHOLD_FLOOR_CREDITS: "-0.5" }),
    ).toThrow("THRESHOLD_FLOOR_CREDITS");
  });

  it("reads the operator's time zone, and refuses one that is not", () => {
    expect(
      loadConfig({ ...minimal, OPERATOR_TIME_ZONE: "America/Montreal" })
        .timeZone,
    ).toBe("America/Montreal");
    expect(() =>
      loadConfig({ ...minimal, OPERATOR_TIME_ZONE: "Mars/Olympus" }),
    ).toThrow("OPERATOR_TIME_ZONE");
  });

  it("reads models.dev from a local mirror only on this machine, for development", () => {
    expect(
      loadConfig({
        ...minimal,
        MODELS_DEV_MIRROR_URL: "http://127.0.0.1:4315/",
      }).modelsDev,
    ).toEqual({
      rawBaseUrl: "http://127.0.0.1:4315/raw",
      apiBaseUrl: "http://127.0.0.1:4315/api",
    });
    expect(() =>
      loadConfig({
        ...minimal,
        MODELS_DEV_MIRROR_URL: "https://mirror.example.test",
      }),
    ).toThrow("MODELS_DEV_MIRROR_URL");
  });

  it("reads the ceiling of a movement in credits", () => {
    expect(
      loadConfig({ ...minimal, MAX_MOVEMENT_CREDITS: "500" })
        .maxMovementHundredths,
    ).toBe(50_000);
    expect(() =>
      loadConfig({ ...minimal, MAX_MOVEMENT_CREDITS: "-1" }),
    ).toThrow("MAX_MOVEMENT_CREDITS");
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

describe("loadConfig: mail", () => {
  const smtp = {
    ...minimal,
    SMTP_HOST: "smtp.example.test",
    SMTP_USER: "metered",
    SMTP_PASSWORD: "do-not-echo-me",
    MAIL_FROM: "Billing <billing@operator.example>",
    OPERATOR_EMAIL: "operator@operator.example",
  };

  it("reads the SMTP server, STARTTLS on 587 by default", () => {
    expect(loadConfig(smtp).mail).toEqual({
      host: "smtp.example.test",
      port: 587,
      security: "starttls",
      user: "metered",
      password: "do-not-echo-me",
      from: "Billing <billing@operator.example>",
      operatorEmail: "operator@operator.example",
    });
  });

  it("needs a sender and the operator's address with a server", () => {
    const { OPERATOR_EMAIL: _operator, ...missing } = smtp;
    expect(() => loadConfig(missing)).toThrow("OPERATOR_EMAIL");
  });

  it("allows SMTP without TLS only on this machine", () => {
    expect(() => loadConfig({ ...smtp, SMTP_SECURITY: "none" })).toThrow(
      "SMTP_SECURITY",
    );
    expect(
      loadConfig({ ...smtp, SMTP_HOST: "127.0.0.1", SMTP_SECURITY: "none" })
        .mail?.security,
    ).toBe("none");
  });

  it("never echoes the SMTP password", () => {
    let message = "";
    try {
      loadConfig({ ...smtp, SMTP_PORT: "nope" });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("SMTP_PORT");
    expect(message).not.toContain("do-not-echo-me");
  });
});

describe("loadConfig: secrets from files", () => {
  const dir = mkdtempSync(join(tmpdir(), "metered-admin-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function secretFile(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  }

  const { ADMIN_SIGNING_KEY: _key, ...withoutKey } = minimal;
  const smtp = {
    SMTP_HOST: "smtp.example.test",
    SMTP_USER: "metered",
    MAIL_FROM: "Billing <billing@operator.example>",
    OPERATOR_EMAIL: "operator@operator.example",
  };

  it("reads the signing key and the SMTP password from the files their _FILE variables name, without the final newline", () => {
    const config = loadConfig({
      ...withoutKey,
      ...smtp,
      ADMIN_SIGNING_KEY_FILE: secretFile("signing-key", `${privateKey}\n`),
      SMTP_PASSWORD_FILE: secretFile("smtp-password", "test-smtp-from-file"),
    });
    expect(config.signingKey).toBe(privateKey);
    expect(config.mail?.password).toBe("test-smtp-from-file");
  });

  it("refuses a secret set both ways", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        ADMIN_SIGNING_KEY_FILE: secretFile("both", privateKey),
      }),
    ).toThrow("ADMIN_SIGNING_KEY and ADMIN_SIGNING_KEY_FILE");
  });

  it("names the variable of a file it cannot read, never the path or a value", () => {
    let message = "";
    try {
      loadConfig({
        ...withoutKey,
        ADMIN_SIGNING_KEY_FILE: join(dir, "missing-do-not-echo"),
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("ADMIN_SIGNING_KEY_FILE: not readable");
    expect(message).not.toContain("do-not-echo");
  });

  it("refuses an empty secret file", () => {
    expect(() =>
      loadConfig({
        ...minimal,
        ...smtp,
        SMTP_PASSWORD_FILE: secretFile("empty", "\n"),
      }),
    ).toThrow("SMTP_PASSWORD_FILE: empty");
  });
});

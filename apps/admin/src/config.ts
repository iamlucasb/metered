import { readFileSync } from "node:fs";
import { readRequestSigner } from "@iamlucasb/metered-protocol";
import { z } from "zod";
import { ECB_DAILY_RATES_URL } from "./billing/ecb";
import type { MailSettings } from "./billing/mailer";

/** An empty variable counts as absent. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    schema.optional(),
  );

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The origin the operator opens: WebAuthn binds every passkey to its host.
 * https, or http on this machine for development.
 */
const originSchema = z
  .url({ protocol: /^https?$/ })
  .transform((value) => new URL(value))
  .refine(
    (url) => url.pathname === "/" && url.search === "" && url.hash === "",
    "an origin only: scheme, host and port",
  )
  .refine(
    (url) => url.protocol === "https:" || LOCAL_HOSTS.has(url.hostname),
    "https, except on localhost",
  )
  .transform((url) => url.origin);

const envSchema = z.object({
  PORT: optional(z.coerce.number().int().positive()).transform(
    (value) => value ?? 8090,
  ),
  /** The address to listen on; `127.0.0.1` keeps a development admin local. */
  HOST: optional(z.string()).transform((value) => value ?? "0.0.0.0"),
  /** The admin's data volume: its SQLite file lives there. */
  DATA_DIR: z.string().min(1),
  ADMIN_ORIGIN: originSchema,
  /** The gateway's internal API, on the network shared with the admin only. */
  GATEWAY_INTERNAL_URL: z
    .url({ protocol: /^https?$/ })
    .transform((value) => value.replace(/\/+$/, "")),
  /** The admin's Ed25519 private key; the gateway holds its public half. */
  ADMIN_SIGNING_KEY: z.string().min(1),
  /** The SMTP server of reminders; absent: reminders wait in the queue. */
  SMTP_HOST: optional(z.string().regex(/^[A-Za-z0-9.:_-]{1,253}$/)),
  SMTP_PORT: optional(z.coerce.number().int().positive().max(65_535)),
  SMTP_SECURITY: optional(z.enum(["starttls", "tls", "none"])),
  SMTP_USER: optional(z.string()),
  SMTP_PASSWORD: optional(z.string()),
  /** The sender of reminders, such as `Billing <billing@operator.example>`. */
  MAIL_FROM: optional(z.string().min(3).max(200)),
  /** Every reminder is copied to this address; test mails go there. */
  OPERATOR_EMAIL: optional(z.email()),
  /** The most credits one invoice, adjustment or credit note may move. */
  /**
   * A local copy of GitHub's raw files (`/raw`) and API (`/api`) to read
   * models.dev from, for development: on this machine only.
   */
  MODELS_DEV_MIRROR_URL: optional(
    z
      .url({ protocol: /^https?$/ })
      .refine(
        (value) => LOCAL_HOSTS.has(new URL(value).hostname),
        "on this machine only",
      )
      .transform((value) => value.replace(/\/+$/, "")),
  ),
  /**
   * A local copy of the ECB's daily reference rates file, for development
   * and the stack test: on this machine only (ADR 0036).
   */
  ECB_RATES_URL: optional(
    z
      .url({ protocol: /^https?$/ })
      .refine(
        (value) => LOCAL_HOSTS.has(new URL(value).hostname),
        "on this machine only",
      ),
  ),
  /** The largest move of the ECB's rate from the one in force taken, in %. */
  EXCHANGE_RATE_MAX_CHANGE_PERCENT: optional(
    z.coerce.number().int().min(1).max(100),
  ).transform((value) => value ?? 10),
  /** Days without an accepted ECB read before « À traiter » says so. */
  EXCHANGE_RATE_STALE_DAYS: optional(
    z.coerce.number().int().min(1).max(365),
  ).transform((value) => value ?? 3),
  MAX_MOVEMENT_CREDITS: optional(
    z.coerce.number().int().positive().max(1_000_000_000),
  ).transform((value) => value ?? 10_000),
  /**
   * The lowest blocking threshold a client may be given, in whole credits;
   * the gateway refuses a state under its own (ADR 0031).
   */
  THRESHOLD_FLOOR_CREDITS: optional(
    z.coerce.number().int().min(-1_000_000_000).max(1_000_000_000),
  ).transform((value) => value ?? -50),
  /** The time zone the admin shows times in, such as `Europe/Paris`. */
  OPERATOR_TIME_ZONE: optional(
    z.string().refine((zone) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, "not a time zone"),
  ).transform((value) => value ?? "Europe/Paris"),
});

/**
 * The secrets, each of which may be read from a file instead, named by the
 * same variable with `_FILE` (ADR 0025): the value then stays out of the
 * container's environment.
 */
const SECRET_VARIABLES = ["ADMIN_SIGNING_KEY", "SMTP_PASSWORD"] as const;

export type Config = {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly origin: string;
  readonly gatewayUrl: string;
  readonly signingKey: string;
  /** Null when no SMTP server is set. */
  readonly mail: MailSettings | null;
  /** The ceiling of one grant, adjustment or credit note, in hundredths. */
  readonly maxMovementHundredths: number;
  /** The lowest blocking threshold a client may be given, in hundredths. */
  readonly thresholdFloorHundredths: number;
  /** Where models.dev is read from: GitHub, or a local mirror. */
  readonly modelsDev: {
    readonly rawBaseUrl: string;
    readonly apiBaseUrl: string;
  };
  /** The daily ECB rate (ADR 0036). */
  readonly exchangeRate: {
    /** The ECB's file, or a local copy. */
    readonly ecbUrl: string;
    /** The largest move from the rate in force taken, in percent. */
    readonly maxChangePercent: number;
    /** Days without an accepted read before the rate is shown stale. */
    readonly staleAfterDays: number;
  };
  /** The time zone times are shown in. */
  readonly timeZone: string;
};

/** Errors name the variable, never its value. */
class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid admin configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/**
 * The environment with each secret set by its `_FILE` variable read from
 * that file, its final newline removed, as the gateway does. Errors name the
 * variable, never the path or the content.
 */
function withSecretFiles(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): Record<string, string | undefined> {
  const resolved = { ...env };
  for (const name of SECRET_VARIABLES) {
    const fileVariable = `${name}_FILE`;
    const path = env[fileVariable];
    if (path === undefined || path === "") continue;
    if (env[name] !== undefined && env[name] !== "") {
      throw new ConfigError([`${name} and ${fileVariable}: set one, not both`]);
    }
    let value: string;
    try {
      value = readFile(path).replace(/\r?\n$/, "");
    } catch {
      throw new ConfigError([`${fileVariable}: not readable`]);
    }
    if (value.trim() === "") throw new ConfigError([`${fileVariable}: empty`]);
    resolved[name] = value;
  }
  return resolved;
}

/**
 * The admin's settings, from the environment and the secret files it
 * names, checked at start.
 */
export function loadConfig(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Config {
  const parsed = envSchema.safeParse(withSecretFiles(env, readFile));
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      ),
    );
  }
  const e = parsed.data;
  try {
    readRequestSigner(e.ADMIN_SIGNING_KEY);
  } catch {
    throw new ConfigError(["ADMIN_SIGNING_KEY: not an Ed25519 private key"]);
  }
  let mail: MailSettings | null = null;
  if (e.SMTP_HOST !== undefined) {
    const missing = (["MAIL_FROM", "OPERATOR_EMAIL"] as const).filter(
      (name) => e[name] === undefined,
    );
    if (missing.length > 0) {
      throw new ConfigError(
        missing.map((name) => `${name}: needed with SMTP_HOST`),
      );
    }
    const security = e.SMTP_SECURITY ?? "starttls";
    if (security === "none" && !LOCAL_HOSTS.has(e.SMTP_HOST)) {
      throw new ConfigError([
        "SMTP_SECURITY: none only for a server on this machine",
      ]);
    }
    mail = {
      host: e.SMTP_HOST,
      port: e.SMTP_PORT ?? (security === "tls" ? 465 : 587),
      security,
      user: e.SMTP_USER ?? null,
      password: e.SMTP_PASSWORD ?? null,
      from: e.MAIL_FROM ?? "",
      operatorEmail: e.OPERATOR_EMAIL ?? "",
    };
  }
  return {
    port: e.PORT,
    host: e.HOST,
    dataDir: e.DATA_DIR,
    origin: e.ADMIN_ORIGIN,
    gatewayUrl: e.GATEWAY_INTERNAL_URL,
    signingKey: e.ADMIN_SIGNING_KEY,
    mail,
    maxMovementHundredths: e.MAX_MOVEMENT_CREDITS * 100,
    thresholdFloorHundredths: e.THRESHOLD_FLOOR_CREDITS * 100,
    modelsDev:
      e.MODELS_DEV_MIRROR_URL === undefined
        ? {
            rawBaseUrl: "https://raw.githubusercontent.com",
            apiBaseUrl: "https://api.github.com",
          }
        : {
            rawBaseUrl: `${e.MODELS_DEV_MIRROR_URL}/raw`,
            apiBaseUrl: `${e.MODELS_DEV_MIRROR_URL}/api`,
          },
    exchangeRate: {
      ecbUrl: e.ECB_RATES_URL ?? ECB_DAILY_RATES_URL,
      maxChangePercent: e.EXCHANGE_RATE_MAX_CHANGE_PERCENT,
      staleAfterDays: e.EXCHANGE_RATE_STALE_DAYS,
    },
    timeZone: e.OPERATOR_TIME_ZONE,
  };
}

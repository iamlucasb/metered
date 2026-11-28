import { readRequestSigner } from "@metered/protocol";
import { z } from "zod";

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
});

export type Config = {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly origin: string;
  readonly gatewayUrl: string;
  readonly signingKey: string;
};

/** Errors name the variable, never its value. */
class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid admin configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/** The admin's settings, from the environment, checked at start. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = envSchema.safeParse(env);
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
  return {
    port: e.PORT,
    host: e.HOST,
    dataDir: e.DATA_DIR,
    origin: e.ADMIN_ORIGIN,
    gatewayUrl: e.GATEWAY_INTERNAL_URL,
    signingKey: e.ADMIN_SIGNING_KEY,
  };
}

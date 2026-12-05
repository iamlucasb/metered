import { readFileSync } from "node:fs";
import {
  createSignedRequestVerifier,
  providerLocationSchema,
  regionSchema,
} from "@iamlucasb/metered-protocol";
import { z } from "zod";
import type { ClientStateRules } from "./store";

/** The fields of a Google service account key the gateway uses. */
const serviceAccountSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().min(1),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  token_uri: z.url(),
});
export type ServiceAccount = z.infer<typeof serviceAccountSchema>;

/** An empty variable counts as absent. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    schema.optional(),
  );

const positiveInt = (fallback: number) =>
  optional(z.coerce.number().int().positive()).transform(
    (value) => value ?? fallback,
  );

const baseUrl = (fallback: string) =>
  optional(z.url({ protocol: /^https?$/ })).transform((value) =>
    (value ?? fallback).replace(/\/+$/, ""),
  );

const envSchema = z.object({
  PORT: positiveInt(8080),
  /** The data volume: the SQLite file lives there. */
  DATA_DIR: z.string().min(1),
  /** The operator's price list, outside the repository. */
  PRICE_LIST_PATH: z.string().min(1),
  /** End to end, streaming included (ADR 0003): 6 minutes. */
  UPSTREAM_TIMEOUT_MS: positiveInt(360_000),
  /**
   * A request body, and a JSON response kept to read its usage, at most:
   * 16 MiB, 8 calls in flight per key (ADR 0034).
   */
  MAX_BODY_BYTES: positiveInt(16 * 1024 * 1024),
  MAX_CONCURRENT_CALLS_PER_KEY: positiveInt(8),
  /**
   * The request bodies and JSON responses the whole gateway holds at once,
   * every key together: 256 MiB, which a 1 GiB container holds with room
   * for the copies a body goes through (ADR 0034).
   */
  MAX_BYTES_IN_FLIGHT: positiveInt(256 * 1024 * 1024),
  OPENAI_API_KEY: optional(z.string()),
  OPENAI_BASE_URL: baseUrl("https://api.openai.com/v1"),
  MISTRAL_API_KEY: optional(z.string()),
  MISTRAL_BASE_URL: baseUrl("https://api.mistral.ai"),
  GOOGLE_SERVICE_ACCOUNT_JSON: optional(z.string()),
  /** Defaults to the project of the service account. */
  VERTEX_PROJECT: optional(z.string().regex(/^[a-z][a-z0-9-]{4,61}$/)),
  VERTEX_LOCATION: optional(providerLocationSchema),
  /**
   * The Vertex AI location of each region a call may ask for, such as
   * `eu=europe-west1,us=us-central1`; absent: `eu` at `VERTEX_LOCATION`
   * when it is in the EU (ADR 0037).
   */
  VERTEX_REGION_LOCATIONS: optional(z.string()),
  VERTEX_API_VERSION: optional(z.enum(["v1", "v1beta1"])),
  /** Defaults to the address of `VERTEX_LOCATION`. */
  VERTEX_BASE_URL: optional(z.url({ protocol: /^https?$/ })),
  /** The internal API's port, for the admin alone (ADR 0015). */
  INTERNAL_PORT: positiveInt(8081),
  /**
   * The internal API's address, or a host name resolved at start (the
   * gateway's alias on the admin's network); absent: every address.
   */
  INTERNAL_HOST: optional(z.string().regex(/^[A-Za-z0-9.:_-]{1,253}$/)),
  /**
   * The admin's Ed25519 public key, or two separated by a comma during a
   * rotation; absent: no internal API.
   */
  ADMIN_PUBLIC_KEY: optional(z.string()),
  /**
   * The lowest blocking threshold a client state may carry, in whole
   * credits, against a typo or a leaked admin key (ADR 0031).
   */
  THRESHOLD_FLOOR_CREDITS: optional(
    z.coerce.number().int().min(-1_000_000_000).max(1_000_000_000),
  ).transform((value) => value ?? -50),
  /** How far above the version held a client state's version may be. */
  MAX_CLIENT_STATE_VERSION_STEP: positiveInt(1_000),
});

/**
 * The secrets, each of which may be read from a file instead, named by the
 * same variable with `_FILE` (Docker or compose secrets): the value then
 * stays out of the container's environment.
 */
const SECRET_VARIABLES = [
  "OPENAI_API_KEY",
  "MISTRAL_API_KEY",
  "GOOGLE_SERVICE_ACCOUNT_JSON",
] as const;

export type Config = {
  readonly port: number;
  readonly dataDir: string;
  readonly priceListPath: string;
  readonly upstreamTimeoutMs: number;
  readonly maxBodyBytes: number;
  readonly maxConcurrentCallsPerKey: number;
  /** The bytes the calls in flight may hold together (ADR 0034). */
  readonly maxBytesInFlight: number;
  readonly openai: { readonly baseUrl: string; readonly apiKey: string } | null;
  readonly mistral: {
    readonly baseUrl: string;
    readonly apiKey: string;
  } | null;
  /** Vertex AI; its location and address are where a call without a region goes. */
  readonly vertex:
    | (VertexLocation & {
        readonly apiVersion: "v1" | "v1beta1";
        readonly project: string;
        /** Where a call asking for each region goes (ADR 0037). */
        readonly regions: ReadonlyMap<string, VertexLocation>;
        readonly account: ServiceAccount;
      })
    | null;
  /** Served only when the admin's public key is set (ADR 0015). */
  readonly internalApi: {
    readonly port: number;
    readonly host: string | null;
    /** One key, or two during a rotation. */
    readonly adminPublicKeys: readonly string[];
  } | null;
  /** What a client state the admin sends must respect (ADR 0031). */
  readonly clientStateRules: ClientStateRules;
};

/** A Vertex AI location and its address. */
export type VertexLocation = {
  readonly location: string;
  readonly baseUrl: string;
};

/**
 * The Vertex AI locations in the EU: the `eu` multi-region and Google
 * Cloud's regions in EU member states, as Google's Vertex AI and Compute
 * Engine locations pages list them (cloud.google.com/vertex-ai/docs/general/locations,
 * cloud.google.com/compute/docs/regions-zones, read on 2026-12-05). Not
 * every `europe-*` region is in the EU: `europe-west2` is London,
 * `europe-west6` Zurich. A location missing here is not in the EU, until
 * it is checked and added (ADR 0037).
 */
const EU_VERTEX_LOCATIONS: ReadonlySet<string> = new Set([
  "eu",
  "europe-west1", // Belgium
  "europe-west3", // Frankfurt, Germany
  "europe-west4", // Netherlands
  "europe-west8", // Milan, Italy
  "europe-west9", // Paris, France
  "europe-west10", // Berlin, Germany
  "europe-west12", // Turin, Italy
  "europe-north1", // Finland
  "europe-north2", // Stockholm, Sweden
  "europe-central2", // Warsaw, Poland
  "europe-southwest1", // Madrid, Spain
]);

/**
 * The address of Vertex AI at a location: the multi-regions `eu` and `us`
 * on `rep.googleapis.com`, `global` without a region, a region before
 * `-aiplatform`.
 */
function vertexBaseUrl(location: string): string {
  if (location === "global") return "https://aiplatform.googleapis.com";
  if (location === "eu" || location === "us") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
}

/** Errors name the variable, never its value. */
class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid gateway configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/**
 * The regions of `VERTEX_REGION_LOCATIONS`, each to its location: comma-
 * separated `region=location` entries, each region once, `eu` in the EU.
 */
function parseRegionLocations(table: string): ReadonlyMap<string, string> {
  const regions = new Map<string, string>();
  for (const entry of table.split(",")) {
    const [region, location, ...rest] = entry
      .split("=")
      .map((part) => part.trim());
    if (
      !regionSchema.safeParse(region).success ||
      !providerLocationSchema.safeParse(location).success ||
      rest.length > 0 ||
      region === undefined ||
      location === undefined ||
      regions.has(region)
    ) {
      throw new ConfigError([
        "VERTEX_REGION_LOCATIONS: region=location entries, separated by commas, each region once",
      ]);
    }
    regions.set(region, location);
  }
  const eu = regions.get("eu");
  if (eu !== undefined && !EU_VERTEX_LOCATIONS.has(eu)) {
    throw new ConfigError([
      "VERTEX_REGION_LOCATIONS: eu must be eu or a Vertex AI location in an EU member state",
    ]);
  }
  return regions;
}

function parseServiceAccount(json: string): ServiceAccount {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ConfigError(["GOOGLE_SERVICE_ACCOUNT_JSON: not valid JSON"]);
  }
  const parsed = serviceAccountSchema.safeParse(value);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join("."));
    throw new ConfigError([
      `GOOGLE_SERVICE_ACCOUNT_JSON: not a service account key (${fields.join(", ")})`,
    ]);
  }
  return parsed.data;
}

/**
 * The environment with each secret set by its `_FILE` variable read from
 * that file, its final newline removed. Errors name the variable, never the
 * path or the content.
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
 * The gateway's settings, from the environment and the secret files it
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
  const account =
    e.GOOGLE_SERVICE_ACCOUNT_JSON === undefined
      ? null
      : parseServiceAccount(e.GOOGLE_SERVICE_ACCOUNT_JSON);
  const location = e.VERTEX_LOCATION ?? "eu";
  const vertexLocation = (at: string): VertexLocation => ({
    location: at,
    baseUrl: (e.VERTEX_BASE_URL ?? vertexBaseUrl(at)).replace(/\/+$/, ""),
  });
  const regionLocations =
    e.VERTEX_REGION_LOCATIONS === undefined
      ? new Map(EU_VERTEX_LOCATIONS.has(location) ? [["eu", location]] : [])
      : parseRegionLocations(e.VERTEX_REGION_LOCATIONS);
  const regions = new Map(
    [...regionLocations].map(([region, at]) => [region, vertexLocation(at)]),
  );
  const adminPublicKeys = e.ADMIN_PUBLIC_KEY?.split(",").map((key) =>
    key.trim(),
  );
  if (adminPublicKeys !== undefined) {
    try {
      createSignedRequestVerifier(adminPublicKeys);
    } catch {
      throw new ConfigError([
        "ADMIN_PUBLIC_KEY: one Ed25519 public key, or two separated by a comma",
      ]);
    }
    if (e.INTERNAL_PORT === e.PORT) {
      throw new ConfigError(["INTERNAL_PORT: must differ from PORT"]);
    }
  }
  if (e.MAX_BYTES_IN_FLIGHT < e.MAX_BODY_BYTES) {
    throw new ConfigError(["MAX_BYTES_IN_FLIGHT: at least MAX_BODY_BYTES"]);
  }
  const config: Config = {
    port: e.PORT,
    dataDir: e.DATA_DIR,
    priceListPath: e.PRICE_LIST_PATH,
    upstreamTimeoutMs: e.UPSTREAM_TIMEOUT_MS,
    maxBodyBytes: e.MAX_BODY_BYTES,
    maxConcurrentCallsPerKey: e.MAX_CONCURRENT_CALLS_PER_KEY,
    maxBytesInFlight: e.MAX_BYTES_IN_FLIGHT,
    openai:
      e.OPENAI_API_KEY === undefined
        ? null
        : { baseUrl: e.OPENAI_BASE_URL, apiKey: e.OPENAI_API_KEY },
    mistral:
      e.MISTRAL_API_KEY === undefined
        ? null
        : { baseUrl: e.MISTRAL_BASE_URL, apiKey: e.MISTRAL_API_KEY },
    vertex:
      account === null
        ? null
        : {
            ...vertexLocation(location),
            apiVersion: e.VERTEX_API_VERSION ?? "v1beta1",
            project: e.VERTEX_PROJECT ?? account.project_id,
            regions,
            account,
          },
    internalApi:
      adminPublicKeys === undefined
        ? null
        : {
            port: e.INTERNAL_PORT,
            host: e.INTERNAL_HOST ?? null,
            adminPublicKeys,
          },
    clientStateRules: {
      thresholdFloorHundredths: e.THRESHOLD_FLOOR_CREDITS * 100,
      maxVersionStep: e.MAX_CLIENT_STATE_VERSION_STEP,
    },
  };
  if (
    config.openai === null &&
    config.mistral === null &&
    config.vertex === null
  ) {
    throw new ConfigError([
      "at least one provider is needed: OPENAI_API_KEY, MISTRAL_API_KEY or GOOGLE_SERVICE_ACCOUNT_JSON (or their _FILE variables)",
    ]);
  }
  return config;
}

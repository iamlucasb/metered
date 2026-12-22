import type {
  AppKeyListing,
  AppSigningKeyListing,
} from "@iamlucasb/metered-protocol";
import type { ClientStateStatus, ClientStates } from "./client-states";
import type { ClientRecord, Clients } from "./clients";
import type { Ledger } from "./ledger";

/**
 * What a client needs before its apps' calls go through and get debited,
 * in the order the operator sets it up.
 */
export type ReadinessKey =
  /** A USD → EUR rate is in force. */
  | "exchange_rate"
  /** The client has a tariff. */
  | "tariff"
  /** One of its apps has an active app key and an active signing key. */
  | "app"
  /** The gateway holds the client's current state (ADR 0031). */
  | "gateway_state"
  /** The balance is not under the blocking threshold (ADR 0032). */
  | "balance";

/**
 * `pending`: sent, the gateway has not confirmed it yet; `unknown`: the
 * gateway could not be read.
 */
export type ReadinessStatus = "ok" | "missing" | "pending" | "unknown";

export type ReadinessItem = {
  readonly key: ReadinessKey;
  readonly status: ReadinessStatus;
};

/** The keys the gateway holds; null when it could not be read. */
export type GatewayKeys = {
  readonly appKeys: readonly AppKeyListing[];
  readonly signingKeys: readonly AppSigningKeyListing[];
} | null;

export type ClientReadinessInput = {
  readonly client: ClientRecord;
  readonly balanceHundredths: number;
  /** The known cost of its waiting calls, which the gateway counts too (ADR 0042). */
  readonly waitingHundredths: number;
  readonly exchangeRateSet: boolean;
  readonly tariffSet: boolean;
  readonly stateStatus: ClientStateStatus;
  readonly keys: GatewayKeys;
};

/** How a client stands, as the clients list names it (GLOSSARY: Standing). */
export type ClientStanding =
  | "active"
  | "low"
  | "pending"
  | "blocked"
  | "not_ready"
  | "inactive";

/** The active keys of an app. */
function activeKeys(
  app: string,
  keys: readonly { readonly app: string; readonly revokedAt: string | null }[],
): number {
  return keys.filter((key) => key.app === app && key.revokedAt === null).length;
}

/** An app can call and report: an active app key and an active signing key. */
export function appReady(app: string, keys: NonNullable<GatewayKeys>): boolean {
  return (
    activeKeys(app, keys.appKeys) > 0 && activeKeys(app, keys.signingKeys) > 0
  );
}

/** The balance the gateway checks the client's calls against. */
const balanceOnGateway = (input: ClientReadinessInput) =>
  input.balanceHundredths - input.waitingHundredths;

/** Each thing a client needs, and where it stands. */
export function clientReadiness(input: ClientReadinessInput): ReadinessItem[] {
  const { client, keys, stateStatus } = input;
  const ok = (condition: boolean): ReadinessStatus =>
    condition ? "ok" : "missing";
  return [
    { key: "exchange_rate", status: ok(input.exchangeRateSet) },
    { key: "tariff", status: ok(input.tariffSet) },
    {
      key: "app",
      status:
        keys === null
          ? "unknown"
          : ok(client.apps.some((app) => appReady(app, keys))),
    },
    {
      key: "gateway_state",
      status:
        stateStatus.kind === "confirmed"
          ? "ok"
          : stateStatus.kind === "pending"
            ? "pending"
            : "missing",
    },
    {
      key: "balance",
      // The gateway refuses calls under the threshold, not at it.
      status: ok(balanceOnGateway(input) >= client.blockingThresholdHundredths),
    },
  ];
}

/**
 * Inactive; not ready while something but the balance is missing; blocked
 * under its blocking threshold; low under its alert threshold, as the
 * balance alerts count them (ADR 0033); pending while the gateway has not
 * confirmed its state; active otherwise. Keys the gateway could not tell
 * are not counted missing.
 */
export function clientStanding(input: ClientReadinessInput): ClientStanding {
  if (!input.client.active) return "inactive";
  const items = clientReadiness(input);
  const missing = items.filter((item) => item.status === "missing");
  if (missing.some((item) => item.key !== "balance")) return "not_ready";
  if (missing.length > 0) return "blocked";
  if (balanceOnGateway(input) < input.client.lowBalanceThresholdHundredths) {
    return "low";
  }
  return items.some((item) => item.status === "pending") ? "pending" : "active";
}

/** Where the admin reads a client's readiness from. */
export type ReadinessSources = {
  readonly clients: Pick<Clients, "exchangeRateAt" | "prices">;
  readonly ledger: Pick<Ledger, "balance" | "waitingHundredths">;
  readonly clientStates: Pick<ClientStates, "status">;
};

/** What a client's readiness is read from, at `at` (ISO). */
export function readinessInputOf(
  sources: ReadinessSources,
  client: ClientRecord,
  keys: GatewayKeys,
  at: string,
): ClientReadinessInput {
  return {
    client,
    balanceHundredths: sources.ledger.balance(client.id),
    waitingHundredths: sources.ledger.waitingHundredths(client.id),
    exchangeRateSet: sources.clients.exchangeRateAt(at) !== null,
    tariffSet: sources.clients
      .prices(client.id)
      .some((price) => price.fromAt <= at),
    stateStatus: sources.clientStates.status(client.id),
    keys,
  };
}

/** An app as the apps overview lists it. */
export type AppOverviewRow = {
  readonly app: string;
  /** The client the app is attached to; null when none. */
  readonly client: { readonly id: number; readonly name: string } | null;
  readonly activeAppKeys: number;
  readonly activeSigningKeys: number;
  /** The last call seen, ISO; null when none is known. */
  readonly lastCallAt: string | null;
  /** Attached, with an active app key and an active signing key. */
  readonly ready: boolean;
};

/**
 * Every app the gateway has a key for or a client holds, by name: its
 * client, its active keys, its last call and whether it is ready.
 */
export function appsOverview(input: {
  readonly clients: readonly ClientRecord[];
  readonly appKeys: readonly AppKeyListing[];
  readonly signingKeys: readonly AppSigningKeyListing[];
  /** The last call of each app, ISO, as far as it is known. */
  readonly lastCalls: ReadonlyMap<string, string>;
}): AppOverviewRow[] {
  const clientOf = new Map(
    input.clients.flatMap((client) =>
      client.apps.map((app) => [app, { id: client.id, name: client.name }]),
    ),
  );
  const apps = new Set([
    ...clientOf.keys(),
    ...input.appKeys.map((key) => key.app),
    ...input.signingKeys.map((key) => key.app),
  ]);
  const keys = { appKeys: input.appKeys, signingKeys: input.signingKeys };
  return [...apps].sort().map((app) => {
    const client = clientOf.get(app) ?? null;
    return {
      app,
      client,
      activeAppKeys: activeKeys(app, input.appKeys),
      activeSigningKeys: activeKeys(app, input.signingKeys),
      lastCallAt: input.lastCalls.get(app) ?? null,
      ready: client !== null && appReady(app, keys),
    };
  });
}

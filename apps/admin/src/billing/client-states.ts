import type { Database } from "bun:sqlite";
import type { ClientState } from "@iamlucasb/metered-protocol";
import type { AuditLog } from "../audit-log";
import type { GatewayClient } from "../gateway-client";
import { migrateBilling } from "./billing-schema";
import type { Clients } from "./clients";
import { clientRateOf } from "./credit-math";
import type { Ledger } from "./ledger";

/** Where a client's state stands on the gateway, as the admin last saw it. */
export type ClientStateStatus =
  /** No state can be sent: the client has no price, or no exchange rate is set. */
  | { readonly kind: "unpriced" }
  /** The gateway holds the client's current state, at this version. */
  | { readonly kind: "confirmed"; readonly version: number }
  /**
   * The gateway does not hold the current state yet: the admin keeps sending
   * it. `version`: the last one given (null before the first).
   */
  | { readonly kind: "pending"; readonly version: number | null }
  /** The gateway refused the version: its threshold is under the floor. */
  | { readonly kind: "under_floor"; readonly version: number }
  /**
   * The gateway holds a version the admin cannot follow: a newer one (an
   * admin restored from a backup) or one too far below (a gateway restored
   * from an old one). Nothing is sent until the operator restarts above it.
   */
  | {
      readonly kind: "needs_restart";
      readonly version: number;
      readonly gatewayVersion: number | null;
    };

/** What a sync did, in clients. */
export type ClientStateSyncOutcome = {
  readonly sent: number;
  /** States the gateway now holds, sent this time or found there. */
  readonly confirmed: number;
  /** States newly refused, or found behind the gateway's. */
  readonly refused: number;
};

/**
 * The full state of each client the gateway refuses calls with (ADR 0031):
 * its balance less the known cost of its waiting calls (ADR 0042),
 * blocking threshold, client rate and apps, and the last usage record read
 * for it (ADR 0039), under a version that goes up by one at each change.
 * The admin sends every state the gateway does not hold yet, at each sync,
 * until it does; a change is pending until then.
 */
export type ClientStates = {
  /**
   * Gives a new version to each state that changed, reads what the gateway
   * holds, and sends what it lacks.
   */
  sync(): Promise<ClientStateSyncOutcome>;
  status(clientId: number): ClientStateStatus;
  /**
   * The states the gateway confirmed it holds, as of the last sync: the
   * clients whose current version is pending or refused are left out.
   */
  confirmed(): ClientState[];
  /**
   * After the operator's check (an admin restored from a backup): every
   * client's version restarts one above the gateway's, and is sent again.
   * It waits for a sync under way, and syncs wait for it.
   */
  restartAboveGateway(): Promise<{ readonly restarted: number }>;
};

type StateRow = {
  client_id: number;
  version: number;
  state: string;
  confirmed_at: string | null;
  refusal: "needs_restart" | "under_floor" | null;
  gateway_version: number | null;
};

/** A state without its version: what a new version is given for. */
type VersionedContent = Omit<ClientState, "clientId" | "version">;

export function createClientStates(dependencies: {
  readonly db: Database;
  readonly clients: Pick<Clients, "list" | "get" | "pricingAt">;
  readonly ledger: Pick<
    Ledger,
    "balance" | "waitingHundredths" | "debitedThroughUsageId"
  >;
  readonly gateway: Pick<GatewayClient, "clientStates" | "sendClientState">;
  readonly auditLog: AuditLog;
  readonly now?: () => number;
}): ClientStates {
  const { db, clients, ledger, gateway, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrateBilling(db);
  const isoNow = () => new Date(now()).toISOString();

  /** The client's state now, as JSON in a fixed order; null without a rate. */
  function contentOf(clientId: number): string | null {
    const client = clients.get(clientId);
    const pricing = clients.pricingAt(clientId, isoNow());
    if (client === null || pricing === null) return null;
    const debitedThroughUsageId = ledger.debitedThroughUsageId(clientId);
    const content: VersionedContent = {
      // Less the known cost of the calls read and still waiting: the
      // gateway stops counting them with this state (ADR 0042).
      balanceHundredths:
        ledger.balance(clientId) - ledger.waitingHundredths(clientId),
      blockingThresholdHundredths: client.blockingThresholdHundredths,
      rateHundredthsPerMillionUsd: clientRateOf(pricing),
      apps: [...client.apps].sort(),
      // The calls the balance covers: the gateway counts those after.
      ...(debitedThroughUsageId !== null && { debitedThroughUsageId }),
    };
    return JSON.stringify(content);
  }

  const rowOf = db.query<StateRow, [number]>(
    "SELECT * FROM client_states WHERE client_id = ?",
  );
  const allRows = db.query<StateRow, []>(
    "SELECT * FROM client_states ORDER BY client_id",
  );
  const confirmedRows = db.query<StateRow, []>(
    `SELECT * FROM client_states WHERE confirmed_at IS NOT NULL
     ORDER BY client_id`,
  );
  const stateOf = (row: StateRow): ClientState => ({
    clientId: row.client_id,
    version: row.version,
    ...(JSON.parse(row.state) as VersionedContent),
  });
  /** Field by field, the apps in any order. */
  const sameState = (a: ClientState, b: ClientState) => {
    const apps = [...a.apps].sort();
    const otherApps = [...b.apps].sort();
    return (
      a.clientId === b.clientId &&
      a.version === b.version &&
      a.balanceHundredths === b.balanceHundredths &&
      a.blockingThresholdHundredths === b.blockingThresholdHundredths &&
      a.rateHundredthsPerMillionUsd === b.rateHundredthsPerMillionUsd &&
      a.debitedThroughUsageId === b.debitedThroughUsageId &&
      apps.length === otherApps.length &&
      apps.every((app, index) => app === otherApps[index])
    );
  };

  // A new version clears a refusal of the threshold, never the need to
  // restart above the gateway.
  const refresh = db.transaction(() => {
    for (const client of clients.list()) {
      const content = contentOf(client.id);
      if (content === null) continue;
      const row = rowOf.get(client.id);
      if (row?.state === content) continue;
      db.query(
        `INSERT INTO client_states (client_id, version, state, versioned_at)
         VALUES (?1, 1, ?2, ?3)
         ON CONFLICT (client_id) DO UPDATE SET version = version + 1,
           state = ?2, versioned_at = ?3, confirmed_at = NULL,
           refusal = CASE WHEN refusal = 'needs_restart'
             THEN refusal ELSE NULL END`,
      ).run(client.id, content, isoNow());
    }
  });

  // Each answer is about the version sent: a newer one given meanwhile
  // is left for the next sync.
  const confirm = (state: ClientState) =>
    db
      .query(
        `UPDATE client_states SET confirmed_at = ?, refusal = NULL
         WHERE client_id = ? AND version = ?`,
      )
      .run(isoNow(), state.clientId, state.version);
  const unconfirm = (state: ClientState) =>
    db
      .query(
        `UPDATE client_states SET confirmed_at = NULL
         WHERE client_id = ? AND version = ?`,
      )
      .run(state.clientId, state.version);
  const refuse = (
    state: ClientState,
    refusal: NonNullable<StateRow["refusal"]>,
    gatewayVersion: number | null,
  ) =>
    db
      .query(
        `UPDATE client_states SET confirmed_at = NULL, refusal = ?,
           gateway_version = ? WHERE client_id = ? AND version = ?`,
      )
      .run(refusal, gatewayVersion, state.clientId, state.version);

  const restart = db.transaction((held: readonly ClientState[]) => {
    const rows = allRows.all();
    for (const row of rows) {
      const gatewayVersion =
        held.find((state) => state.clientId === row.client_id)?.version ?? 0;
      db.query(
        `UPDATE client_states SET version = ?, versioned_at = ?,
           confirmed_at = NULL, refusal = NULL, gateway_version = NULL
         WHERE client_id = ?`,
      ).run(gatewayVersion + 1, isoNow(), row.client_id);
    }
    auditLog.append("operator", "client_states.restarted", {
      clients: rows.length,
    });
    return rows.length;
  });

  // A sync and a restart never overlap: a restart reads the gateway's
  // versions and restarts above them with no send in between, which would
  // leave it behind.
  let lastRun: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
    const result = lastRun.then(run, run);
    lastRun = result.catch(() => undefined);
    return result;
  }

  async function sync(): Promise<ClientStateSyncOutcome> {
    refresh.immediate();
    const held = new Map(
      (await gateway.clientStates()).map((state) => [state.clientId, state]),
    );
    let sent = 0;
    let confirmed = 0;
    let refused = 0;
    for (const row of allRows.all()) {
      if (row.refusal === "needs_restart") continue;
      const state = stateOf(row);
      const gatewayState = held.get(row.client_id);
      if (gatewayState !== undefined && sameState(gatewayState, state)) {
        if (row.confirmed_at === null) {
          confirm(state);
          confirmed += 1;
        }
        continue;
      }
      if (gatewayState !== undefined && gatewayState.version >= state.version) {
        refuse(state, "needs_restart", gatewayState.version);
        refused += 1;
        continue;
      }
      if (row.refusal === "under_floor") continue;
      unconfirm(state);
      sent += 1;
      const answer = await gateway.sendClientState(state);
      if (answer.kind === "accepted") {
        confirm(state);
        confirmed += 1;
      } else if (answer.kind === "under_floor") {
        refuse(state, "under_floor", gatewayState?.version ?? null);
        refused += 1;
      } else if (answer.held !== null && sameState(answer.held, state)) {
        // The gateway got it already: its answer was lost.
        confirm(state);
        confirmed += 1;
      } else {
        refuse(state, "needs_restart", answer.held?.version ?? null);
        refused += 1;
      }
    }
    return { sent, confirmed, refused };
  }

  return {
    sync: () => oneAtATime(sync),

    status(clientId) {
      const content = contentOf(clientId);
      if (content === null) return { kind: "unpriced" };
      const row = rowOf.get(clientId);
      if (row === null) return { kind: "pending", version: null };
      if (row.refusal === "needs_restart") {
        return {
          kind: "needs_restart",
          version: row.version,
          gatewayVersion: row.gateway_version,
        };
      }
      if (row.state !== content) {
        return { kind: "pending", version: row.version };
      }
      if (row.refusal === "under_floor") {
        return { kind: "under_floor", version: row.version };
      }
      if (row.confirmed_at !== null) {
        return { kind: "confirmed", version: row.version };
      }
      return { kind: "pending", version: row.version };
    },

    confirmed: () => confirmedRows.all().map(stateOf),

    restartAboveGateway: () =>
      oneAtATime(async () => {
        const held = await gateway.clientStates();
        return { restarted: restart.immediate(held) };
      }),
  };
}

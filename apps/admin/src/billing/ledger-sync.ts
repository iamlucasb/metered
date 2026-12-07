import type { GatewayClient } from "../gateway-client";
import type { ClientStateSyncOutcome, ClientStates } from "./client-states";
import type { Ledger } from "./ledger";
import type { Reminders } from "./reminders";

export type SyncOutcome = {
  /** New consumption reports read from the gateway. */
  readonly pulled: number;
  /**
   * Copies whose calls ended since the last sync, read from the gateway,
   * `internal` calls one per app (ADR 0039).
   */
  readonly pulledCopies: number;
  /** Debits written: of the copies' calls, or of reports held before. */
  readonly debited: number;
  /** Debits sent to the gateway, new or changed by a refund. */
  readonly pushedDebits: number;
  /** Debits the gateway did not take; none since ADR 0039. */
  readonly refusedDebits: number;
  /**
   * New reports that disagree with the ledger's under their id or copy (a
   * store restored on one side): kept apart, not debited.
   */
  readonly conflicts: number;
  /** The gateway already held newer balances (another run won the race). */
  readonly staleBalances: boolean;
  /** The clients' states, sent once the debits are in the balances. */
  readonly clientStates: ClientStateSyncOutcome;
  /** Balance alerts queued on the gateway's live balances (ADR 0033). */
  readonly balanceAlerts: number;
};

/**
 * The link between the gateway's calls and the admin's ledger (ADR 0039):
 * the admin pulls, through the gateway's internal API, the new consumption
 * reports (ADR 0019), then the calls ended since the last sync, and debits
 * each copy's completed calls, `internal` ones one debit per app; it sends
 * back each reported copy's debits and every app's balance, which the
 * gateway serves to the apps, and the clients' states (ADR 0031), which
 * hold those debits and name the last call read, so the live balance does
 * not bounce back up; the live balances the gateway then counts on the
 * states it confirmed raise the balance alerts (ADR 0033). The gateway
 * never calls the admin. A run asked for during another one runs once
 * after it.
 */
export type LedgerSync = {
  run(): Promise<SyncOutcome>;
};

export function createLedgerSync(dependencies: {
  readonly gateway: Pick<
    GatewayClient,
    | "consumptionReports"
    | "endedCalls"
    | "recordConsumptionDebits"
    | "replaceCreditBalances"
    | "clientLiveBalances"
  >;
  readonly ledger: Pick<
    Ledger,
    | "reportCursor"
    | "recordReports"
    | "debitPendingReports"
    | "callCursor"
    | "startDebitingCalls"
    | "recordEndedCalls"
    | "debitPendingCalls"
    | "unpushedDebits"
    | "markDebitsPushed"
    | "appBalances"
  >;
  readonly clientStates: Pick<ClientStates, "sync" | "confirmed">;
  readonly reminders: Pick<Reminders, "checkBalances">;
  /** Debits sent per request; the gateway takes at most 1000. */
  readonly debitBatchSize?: number;
  readonly now?: () => number;
}): LedgerSync {
  const { gateway, ledger, clientStates, reminders } = dependencies;
  const now = dependencies.now ?? Date.now;
  const debitBatchSize = dependencies.debitBatchSize ?? 500;

  async function once(): Promise<SyncOutcome> {
    let pulled = 0;
    let conflicts = 0;
    // The last report held is read again: a gateway that gave its id to
    // another report shows it there.
    let after = Math.max(ledger.reportCursor() - 1, 0);
    for (;;) {
      const page = await gateway.consumptionReports(after);
      const recorded = ledger.recordReports(page.reports);
      pulled += recorded.recorded;
      conflicts += recorded.conflicts;
      after = page.reports.at(-1)?.id ?? after;
      if (!page.more || page.reports.length === 0) break;
    }
    // The reports first: a report's calls ended before it, so the calls
    // read next hold them all.
    let pulledCopies = 0;
    let cursor = ledger.callCursor();
    if (cursor === null) {
      // The first sync of ADR 0039: calls are debited from the gateway's
      // next record on; the reports held now, by report, once.
      ledger.startDebitingCalls(
        (await gateway.endedCalls(null)).throughUsageId,
      );
    } else {
      for (;;) {
        const page = await gateway.endedCalls(cursor);
        pulledCopies += ledger.recordEndedCalls({
          after: cursor,
          throughUsageId: page.throughUsageId,
          copies: page.copies,
        }).recorded;
        const next = ledger.callCursor();
        if (!page.more || next === null || next === cursor) break;
        cursor = next;
      }
    }
    const debited =
      ledger.debitPendingReports().debited + ledger.debitPendingCalls().debited;
    const debits = ledger.unpushedDebits();
    let refusedDebits = 0;
    for (let start = 0; start < debits.length; start += debitBatchSize) {
      const batch = debits.slice(start, start + debitBatchSize);
      refusedDebits += (await gateway.recordConsumptionDebits(batch)).refused;
      ledger.markDebitsPushed(batch);
    }
    const balances = await gateway.replaceCreditBalances({
      asOf: new Date(now()).toISOString(),
      balances: ledger.appBalances(),
    });
    const states = await clientStates.sync();
    // The live balance of each confirmed version only: the one the gateway
    // checks calls against, debited or not (ADR 0033).
    const confirmed = new Map(
      clientStates.confirmed().map((state) => [state.clientId, state.version]),
    );
    const live = (await gateway.clientLiveBalances())
      .filter((balance) => confirmed.get(balance.clientId) === balance.version)
      .map((balance) => ({
        clientId: balance.clientId,
        balanceHundredths: balance.balanceHundredths,
        blockingThresholdHundredths: balance.thresholdHundredths,
      }));
    return {
      pulled,
      pulledCopies,
      debited,
      pushedDebits: debits.length,
      refusedDebits,
      conflicts,
      staleBalances: balances === "stale",
      clientStates: states,
      balanceAlerts: reminders.checkBalances(live),
    };
  }

  let running: Promise<SyncOutcome> | null = null;
  let next: Promise<SyncOutcome> | null = null;

  return {
    run() {
      if (running === null) {
        running = once().finally(() => {
          running = null;
        });
        return running;
      }
      if (next === null) {
        next = running
          .catch(() => undefined)
          .then(() => {
            next = null;
            running = once().finally(() => {
              running = null;
            });
            return running;
          });
      }
      return next;
    },
  };
}

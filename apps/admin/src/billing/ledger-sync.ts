import type { GatewayClient } from "../gateway-client";
import type { Ledger } from "./ledger";

export type SyncOutcome = {
  /** New consumption reports read from the gateway. */
  readonly pulled: number;
  readonly debited: number;
  /** Debits sent to the gateway, new or changed by a refund. */
  readonly pushedDebits: number;
  /** Debits the gateway refused: it holds another amount for the report. */
  readonly refusedDebits: number;
  /** The gateway already held newer balances (another run won the race). */
  readonly staleBalances: boolean;
};

/**
 * The link between the gateway's consumption reports and the admin's ledger
 * (ADR 0019): the admin pulls the new reports through the gateway's internal
 * API, debits them, then sends back each debit and every app's balance, which
 * the gateway serves to the apps. The gateway never calls the admin. A run
 * asked for during another one runs once after it.
 */
export type LedgerSync = {
  run(): Promise<SyncOutcome>;
};

export function createLedgerSync(dependencies: {
  readonly gateway: Pick<
    GatewayClient,
    "consumptionReports" | "recordConsumptionDebits" | "replaceCreditBalances"
  >;
  readonly ledger: Pick<
    Ledger,
    | "reportCursor"
    | "recordReports"
    | "debitPendingReports"
    | "unpushedDebits"
    | "markDebitsPushed"
    | "appBalances"
  >;
  /** Debits sent per request; the gateway takes at most 1000. */
  readonly debitBatchSize?: number;
  readonly now?: () => number;
}): LedgerSync {
  const { gateway, ledger } = dependencies;
  const now = dependencies.now ?? Date.now;
  const debitBatchSize = dependencies.debitBatchSize ?? 500;

  async function once(): Promise<SyncOutcome> {
    let pulled = 0;
    for (;;) {
      const page = await gateway.consumptionReports(ledger.reportCursor());
      ledger.recordReports(page.reports);
      pulled += page.reports.length;
      if (!page.more || page.reports.length === 0) break;
    }
    const { debited } = ledger.debitPendingReports();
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
    return {
      pulled,
      debited,
      pushedDebits: debits.length,
      refusedDebits,
      staleBalances: balances === "stale",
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

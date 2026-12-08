import type { ClientLiveBalance } from "@iamlucasb/metered-protocol";
import {
  type BalanceHeaders,
  METERED_HEADERS,
} from "@iamlucasb/metered-protocol";
import type { PlainMeteredErrorType } from "./metered-error";
import type { StateSpend, Store } from "./store";

// The live balance of a client (ADR 0032): the last state the admin sent
// for it, less the cost of its apps' calls ended since, converted to
// credits at its rate. Computed from the gateway's own file before each
// call, never by asking the admin.

/**
 * A client's live balance, in integer hundredths of a credit, as its
 * headers carry it, and whether its apps are refused: strictly under the
 * threshold.
 */
export type LiveBalance = BalanceHeaders & { readonly blocked: boolean };

/** The live balance of an app's client, or why there is none. */
export type AppBalance =
  | { readonly kind: "live"; readonly balance: LiveBalance }
  /** No state of the app's client has reached the gateway yet. */
  | { readonly kind: "unknown" }
  /** The app belongs to no client. */
  | { readonly kind: "not_attached" };

/**
 * The metered error of an app without a live balance, the same on its AI
 * calls and on `/v1/balance`.
 */
export const NO_LIVE_BALANCE = {
  unknown: {
    type: "balance_unknown",
    message: "The gateway has received no state of this app's client yet.",
  },
  not_attached: {
    type: "app_not_attached",
    message: "This app belongs to no client.",
  },
} as const satisfies Record<
  Exclude<AppBalance["kind"], "live">,
  { readonly type: PlainMeteredErrorType; readonly message: string }
>;

const MICRO_USD_PER_MILLION_USD = 1_000_000_000_000n;

/**
 * Micro-dollars in hundredths of a credit at a client rate (hundredths a
 * million dollars), rounded up: the live balance never errs in the client's
 * favour.
 */
function hundredthsUp(costMicroUsd: number, rate: number): number {
  const product = BigInt(costMicroUsd) * BigInt(rate);
  return Number(
    (product + MICRO_USD_PER_MILLION_USD - 1n) / MICRO_USD_PER_MILLION_USD,
  );
}

/**
 * The same, to the nearest hundredth, half up: as the admin rounds the debit
 * of a copy's calls (ADR 0039).
 */
function hundredthsHalfUp(costMicroUsd: number, rate: number): number {
  const product = BigInt(costMicroUsd) * BigInt(rate);
  return Number(
    (2n * product + MICRO_USD_PER_MILLION_USD) /
      (2n * MICRO_USD_PER_MILLION_USD),
  );
}

/**
 * What the calls since the state take from it: each copy's completed calls
 * as their debit will (ADR 0039), so that the state that debits them leaves
 * the live balance where it was; the others, never debited (failed, or of
 * unknown cost at the reserved cost), together, rounded up.
 */
function spentHundredths(spend: StateSpend): number {
  const rate = spend.state.rateHundredthsPerMillionUsd;
  let copies = 0;
  let copiesMicroUsd = 0;
  for (const cost of spend.copiesMicroUsd) {
    copies += hundredthsHalfUp(cost, rate);
    copiesMicroUsd += cost;
  }
  return copies + hundredthsUp(spend.spentMicroUsd - copiesMicroUsd, rate);
}

/** A client's live balance, from its state and what it spent since. */
function liveBalanceFrom(spend: StateSpend): LiveBalance {
  const { state } = spend;
  const balanceHundredths = state.balanceHundredths - spentHundredths(spend);
  return {
    balanceHundredths,
    thresholdHundredths: state.blockingThresholdHundredths,
    version: state.version,
    asOf: spend.receivedAt,
    blocked: balanceHundredths < state.blockingThresholdHundredths,
  };
}

/** The live balance of `app`'s client, from the gateway's file alone. */
export function liveBalanceOf(
  store: Pick<Store, "clientSpend">,
  app: string,
): AppBalance {
  const spend = store.clientSpend(app);
  if (spend.kind === "no_state") return { kind: "unknown" };
  if (spend.kind === "not_attached") return { kind: "not_attached" };
  return { kind: "live", balance: liveBalanceFrom(spend) };
}

/**
 * The live balance of every client the gateway holds a state of, as its
 * calls are checked against it: what the admin's balance alerts follow
 * (ADR 0033).
 */
export function clientLiveBalances(
  store: Pick<Store, "clientSpends">,
): ClientLiveBalance[] {
  return store.clientSpends().map((spend) => ({
    clientId: spend.state.clientId,
    ...liveBalanceFrom(spend),
  }));
}

/** The headers of a live balance, as a relayed response carries them. */
export function balanceHeaders(
  balance: LiveBalance,
): Readonly<Record<string, string>> {
  return {
    [METERED_HEADERS.balance]: String(balance.balanceHundredths),
    [METERED_HEADERS.threshold]: String(balance.thresholdHundredths),
    [METERED_HEADERS.version]: String(balance.version),
    [METERED_HEADERS.asOf]: balance.asOf,
  };
}

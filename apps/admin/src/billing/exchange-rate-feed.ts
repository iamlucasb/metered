import type { Database } from "bun:sqlite";
import { migrate } from "../admin-database";
import type { AuditLog } from "../audit-log";
import { migrateBilling } from "./billing-schema";
import type { Clients } from "./clients";
import { type EcbSource, EcbUnavailableError } from "./ecb";

/**
 * `auto`: the ECB's rate is read once a day and becomes a new version when
 * it differs; `manual`: the operator's rate stays until switched back.
 */
export type ExchangeRateMode = "auto" | "manual";

/**
 * One read of the ECB's file: `updated` made a new version, `unchanged`
 * found the rate in force, `failed` could not read it, `implausible`
 * refused a rate too far from the one in force.
 */
export type RateCheck = {
  readonly checkedAt: string;
  readonly outcome: "updated" | "unchanged" | "failed" | "implausible";
  /** Why a read failed; null otherwise. */
  readonly reason: string | null;
  /** The ECB's day and rate read; null when the read failed. */
  readonly rateDate: string | null;
  readonly microEurPerUsd: number | null;
};

export type ExchangeRateFeedStatus = {
  readonly mode: ExchangeRateMode;
  /** When the mode was last set, ISO. */
  readonly modeSince: string;
  readonly lastCheck: RateCheck | null;
  /**
   * In the automatic mode, when no read was accepted for the configured
   * days: since when (the last accepted read, or the start of the mode) and
   * for how many whole days. Null otherwise.
   */
  readonly stale: { readonly since: string; readonly days: number } | null;
  /** The largest move from the rate in force taken, in percent. */
  readonly maxChangePercent: number;
};

/** What the feed logs: the ECB's day and rates, never anything else. */
export type ExchangeRateFeedLogLine =
  | {
      readonly level: "info";
      readonly msg: "exchange rate updated";
      readonly rateDate: string;
      readonly microEurPerUsd: number;
    }
  | {
      readonly level: "error";
      readonly msg: "exchange rate check failed";
      readonly reason: string;
    }
  | {
      readonly level: "error";
      readonly msg: "exchange rate refused";
      readonly rateDate: string;
      readonly microEurPerUsd: number;
      readonly inForceMicroEurPerUsd: number;
      readonly maxChangePercent: number;
    };

/**
 * The instance's USD → EUR rate kept up to date (ADR 0036): in the
 * automatic mode, the ECB's daily reference rate becomes a new version of
 * the rate when it differs from the one in force; the operator may set a
 * rate by hand, which switches to the manual mode. Versions stay in
 * `Clients`, in force from when they are recorded.
 */
export type ExchangeRateFeed = {
  status(): ExchangeRateFeedStatus;
  /** Journaled when it changes the mode. */
  setMode(mode: ExchangeRateMode): void;
  /** A rate set by hand: a new version, and the manual mode. */
  setByHand(microEurPerUsd: number): void;
  /**
   * In the automatic mode, reads the ECB when no read was made since the
   * mode started, the last one failed, or it is a day old; null otherwise.
   * Called at each tick: a failed read is tried again at the next one.
   */
  updateIfDue(): Promise<RateCheck | null>;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export const EXCHANGE_RATE_FEED_MIGRATIONS: readonly string[] = [
  `CREATE TABLE exchange_rate_mode (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    mode TEXT NOT NULL CHECK (mode IN ('auto', 'manual')),
    set_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE exchange_rate_checks (
    id INTEGER PRIMARY KEY,
    checked_at TEXT NOT NULL,
    outcome TEXT NOT NULL
      CHECK (outcome IN ('updated', 'unchanged', 'failed', 'implausible')),
    reason TEXT,
    rate_date TEXT,
    micro_eur_per_usd INTEGER
  ) STRICT;`,
];

type CheckRow = {
  checked_at: string;
  outcome: RateCheck["outcome"];
  reason: string | null;
  rate_date: string | null;
  micro_eur_per_usd: number | null;
};

const checkOf = (row: CheckRow): RateCheck => ({
  checkedAt: row.checked_at,
  outcome: row.outcome,
  reason: row.reason,
  rateDate: row.rate_date,
  microEurPerUsd: row.micro_eur_per_usd,
});

export function createExchangeRateFeed(dependencies: {
  readonly db: Database;
  readonly clients: Pick<Clients, "setExchangeRate" | "exchangeRateAt">;
  readonly auditLog: AuditLog;
  readonly source: EcbSource;
  /** The largest move from the rate in force taken, in percent. */
  readonly maxChangePercent: number;
  /** Days without an accepted read before the rate is shown stale. */
  readonly staleAfterDays: number;
  readonly now?: () => number;
  readonly log?: (line: ExchangeRateFeedLogLine) => void;
}): ExchangeRateFeed {
  const { db, clients, auditLog, source } = dependencies;
  const { maxChangePercent, staleAfterDays } = dependencies;
  const now = dependencies.now ?? Date.now;
  const log = dependencies.log ?? (() => {});
  const nowIso = () => new Date(now()).toISOString();
  migrateBilling(db);
  migrate(db, "exchange-rate-feed", EXCHANGE_RATE_FEED_MIGRATIONS);
  // The first start with the feed: an instance that already has a rate
  // keeps it, in the manual mode; a new one starts automatic.
  db.query(
    `INSERT OR IGNORE INTO exchange_rate_mode (id, mode, set_at)
     SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM exchange_rates)
       THEN 'manual' ELSE 'auto' END, ?`,
  ).run(nowIso());

  const modeRow = db.query<{ mode: ExchangeRateMode; set_at: string }, []>(
    "SELECT mode, set_at FROM exchange_rate_mode WHERE id = 1",
  );
  const writeMode = db.query(
    "UPDATE exchange_rate_mode SET mode = ?, set_at = ? WHERE id = 1",
  );
  const latestCheck = db.query<CheckRow, []>(
    "SELECT * FROM exchange_rate_checks ORDER BY id DESC LIMIT 1",
  );
  const latestAccepted = db.query<{ checked_at: string }, []>(
    `SELECT checked_at FROM exchange_rate_checks
     WHERE outcome IN ('updated', 'unchanged') ORDER BY id DESC LIMIT 1`,
  );
  const insertCheck = db.query(
    `INSERT INTO exchange_rate_checks (checked_at, outcome, reason, rate_date,
       micro_eur_per_usd) VALUES (?, ?, ?, ?, ?)`,
  );

  const currentMode = () => {
    const row = modeRow.get();
    if (row === null) throw new Error("the exchange rate mode is missing");
    return row;
  };

  const setMode = db.transaction((mode: ExchangeRateMode) => {
    if (currentMode().mode === mode) return;
    writeMode.run(mode, nowIso());
    auditLog.append("operator", "exchange_rate.mode_set", { mode });
  });

  const setByHand = db.transaction((microEurPerUsd: number) => {
    setMode("manual");
    clients.setExchangeRate(microEurPerUsd);
  });

  /** Records a read: a new version when it is taken and differs. */
  const record = db.transaction((check: RateCheck) => {
    insertCheck.run(
      check.checkedAt,
      check.outcome,
      check.reason,
      check.rateDate,
      check.microEurPerUsd,
    );
    if (
      check.outcome === "updated" &&
      check.rateDate !== null &&
      check.microEurPerUsd !== null
    ) {
      clients.setExchangeRate(check.microEurPerUsd, {
        kind: "ecb",
        rateDate: check.rateDate,
      });
    }
  });

  async function read(): Promise<RateCheck> {
    const checkedAt = nowIso();
    let rate: Awaited<ReturnType<EcbSource["latest"]>>;
    try {
      rate = await source.latest();
    } catch (error) {
      const reason =
        error instanceof EcbUnavailableError
          ? error.reason
          : error instanceof Error
            ? error.name
            : "unknown";
      log({ level: "error", msg: "exchange rate check failed", reason });
      return {
        checkedAt,
        outcome: "failed",
        reason,
        rateDate: null,
        microEurPerUsd: null,
      };
    }
    const inForce = clients.exchangeRateAt(checkedAt);
    const read = { checkedAt, reason: null, ...rate };
    if (inForce === rate.microEurPerUsd) {
      return { ...read, outcome: "unchanged" };
    }
    if (
      inForce !== null &&
      Math.abs(rate.microEurPerUsd - inForce) * 100 > maxChangePercent * inForce
    ) {
      log({
        level: "error",
        msg: "exchange rate refused",
        rateDate: rate.rateDate,
        microEurPerUsd: rate.microEurPerUsd,
        inForceMicroEurPerUsd: inForce,
        maxChangePercent,
      });
      return { ...read, outcome: "implausible" };
    }
    log({
      level: "info",
      msg: "exchange rate updated",
      rateDate: rate.rateDate,
      microEurPerUsd: rate.microEurPerUsd,
    });
    return { ...read, outcome: "updated" };
  }

  /** The read under way, if any. */
  let inFlight: Promise<RateCheck | null> | null = null;

  const feed: ExchangeRateFeed = {
    status() {
      const { mode, set_at: modeSince } = currentMode();
      const last = latestCheck.get();
      let stale: ExchangeRateFeedStatus["stale"] = null;
      if (mode === "auto") {
        const accepted = latestAccepted.get()?.checked_at ?? null;
        const since =
          accepted !== null && accepted > modeSince ? accepted : modeSince;
        const days = Math.floor((now() - Date.parse(since)) / DAY_MS);
        if (days >= staleAfterDays) stale = { since, days };
      }
      return {
        mode,
        modeSince,
        lastCheck: last === null ? null : checkOf(last),
        stale,
        maxChangePercent,
      };
    },

    setMode: (mode) => setMode.immediate(mode),

    setByHand: (microEurPerUsd) => setByHand.immediate(microEurPerUsd),

    updateIfDue() {
      // One read at a time: a second call while one runs gets its outcome,
      // never a second version of the same rate.
      inFlight ??= readIfDue().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };

  /** Reads the ECB when due, in the automatic mode. */
  async function readIfDue(): Promise<RateCheck | null> {
    const { mode, set_at: modeSince } = currentMode();
    if (mode !== "auto") return null;
    const last = latestCheck.get();
    if (
      last !== null &&
      last.checked_at >= modeSince &&
      last.outcome !== "failed" &&
      now() - Date.parse(last.checked_at) < DAY_MS
    ) {
      return null;
    }
    const check = await read();
    // The operator may have switched to manual during the read.
    if (currentMode().mode !== "auto") return null;
    record.immediate(check);
    return check;
  }
  return feed;
}

import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AppKeyLimits,
  type AppModelUsage,
  type AppSigningKeyListing,
  appKeyLimitsSchema,
  type ClientState,
  type ConsumptionDebits,
  type ConsumptionReceipt,
  type ConsumptionReport,
  type ConsumptionReportPage,
  type CopyUsageList,
  type CreditBalances,
  DEFAULT_APP_KEY_LIMITS,
  type EndedCallsPage,
  type Provider,
  type Statement,
  type UsageDay,
  type UsageMonth,
} from "@iamlucasb/metered-protocol";
import { NO_USAGE, type Usage } from "./pricing";

/** The app an app key belongs to. */
export type KeyOwner = { readonly keyId: number; readonly app: string };

/** An app key as listed: never the key, never its hash. */
export type AppKeyListing = {
  readonly id: number;
  readonly app: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
};

/** How a relayed call ended, for the gateway, or that it has not ended. */
export type CallOutcome =
  /**
   * The call is in flight: recorded before it is sent, its record replaced
   * when it ends (ADR 0034).
   */
  | "started"
  /**
   * The gateway stopped before the call ended (a crash, a kill): its
   * started record, kept as unknown usage when the gateway starts again.
   */
  | "interrupted"
  /** The response reached the app in full, whatever its status. */
  | "completed"
  /** The app went away before the end; the call was cancelled upstream. */
  | "aborted"
  /** The provider took longer than the gateway's timeout. */
  | "timeout"
  /** The provider could not be reached, or broke the connection. */
  | "upstream_error";

/** One usage record: metadata only, never any content (ADR 0005). */
export type UsageRecord = {
  readonly at: string;
  readonly app: string;
  readonly keyId: number;
  readonly copyRef: string;
  readonly attemptRef: string;
  readonly provider: Provider;
  readonly operation: string;
  readonly model: string | null;
  readonly status: number;
  readonly outcome: CallOutcome;
  readonly durationMs: number;
  readonly usage: Usage;
  /**
   * The provider may have billed the call, but the gateway could not read
   * all of its usage: a success without usage, or a response cut before its
   * end. Its cost is unknown (null), never 0; its counters are what was read.
   */
  readonly usageUnknown: boolean;
  readonly costMicroUsd: number | null;
  readonly priceListVersion: string;
};

/** The calls a stopped gateway left started, as the gateway found them. */
export type InterruptedCalls = {
  readonly calls: number;
  /** When the oldest of them started; null without any. */
  readonly oldestStartedAt: string | null;
};

/**
 * What the gateway knows of a call before sending it: its started record
 * has no status, no counters and an unknown cost (ADR 0034).
 */
export type CallStart = Pick<
  UsageRecord,
  | "at"
  | "app"
  | "keyId"
  | "copyRef"
  | "attemptRef"
  | "provider"
  | "operation"
  | "model"
  | "priceListVersion"
>;

/** The usage of one provider model over a month: counters only. */
export type ModelUsageTotal = {
  readonly provider: Provider;
  readonly model: string | null;
  readonly calls: number;
  /** Calls recorded without a cost: their model had no price. */
  readonly callsWithoutPrice: number;
  /** Calls recorded without a cost: their usage could not be read. */
  readonly callsWithUnknownUsage: number;
  readonly usage: Usage;
  /** The cost of the priced calls, in integer micro-dollars. */
  readonly costMicroUsd: number;
};

export type MonthUsage = {
  readonly models: ModelUsageTotal[];
  readonly priceListVersions: string[];
};

/** What recording a consumption report did (ADR 0019). */
export type ConsumptionReportResult =
  /** A new report, or the same one again (`replayed`): its receipt. */
  | {
      readonly kind: "recorded";
      readonly replayed: boolean;
      readonly receipt: ConsumptionReceipt;
      readonly costMicroUsd: number;
      readonly calls: number;
    }
  /** The copy was reported already, with another attempt or time. */
  | { readonly kind: "conflict" }
  /** The reported attempt has no call: nothing to debit, a wrong ref. */
  | { readonly kind: "no_calls" };

/** What a client state must respect to be kept (ADR 0031). */
export type ClientStateRules = {
  /** The lowest blocking threshold a client may have, in hundredths. */
  readonly thresholdFloorHundredths: number;
  /** How far above the version held a new one may be. */
  readonly maxVersionStep: number;
};

/**
 * What the gateway did with a client state the admin sent (ADR 0031); a
 * refused one leaves the state held as it was.
 */
export type ClientStateAcceptance =
  | { readonly kind: "accepted" }
  /** Its version is not above the one held. */
  | { readonly kind: "stale"; readonly held: ClientState }
  /** Its version is too far above the one held (or above 0, for a first one). */
  | { readonly kind: "too_far"; readonly held: ClientState | null }
  /** Its blocking threshold is under the floor. */
  | { readonly kind: "under_floor"; readonly held: ClientState | null };

/** An app's balance as the admin last sent it with every app's (ADR 0019). */
export type AdminAppBalance = {
  readonly balanceHundredths: number;
  readonly lowBalanceThresholdHundredths: number;
  readonly asOf: string;
};

/**
 * A client state the gateway holds and the cost of the client's calls ended
 * since it was received: what its live balance starts from (ADR 0032).
 */
export type StateSpend = {
  readonly kind: "state";
  readonly state: ClientState;
  /** When the gateway accepted the state, UTC. */
  readonly receivedAt: string;
  /**
   * The cost of the calls of the client's apps ended since the last record
   * its balance debited (or since it was received), in micro-dollars; a
   * call without a cost counts at its key's reserved cost, never 0.
   */
  readonly spentMicroUsd: number;
  /**
   * Of that cost, per app and copy ref, the completed calls a debit will
   * cover (ADR 0039): each part is rounded on its own, as the debit is.
   */
  readonly copiesMicroUsd: readonly number[];
};

/** What the live balance of an app's client starts from, or why there is none. */
export type ClientSpend =
  | StateSpend
  /**
   * No state names the app, but the admin may yet send one: it attaches the
   * app to a client in its last balances, or it has sent none yet.
   */
  | { readonly kind: "no_state" }
  /** The admin's last balances leave the app out: it is in no client. */
  | { readonly kind: "not_attached" };

/**
 * The gateway's SQLite file (ADR 0007): the app keys, as hashes, and the
 * usage records. Several processes may open it (the gateway and the key
 * command); WAL mode lets them.
 */
export type Store = {
  /** A new key for `app`, returned once: only its hash is kept. */
  addAppKey(app: string): { readonly id: number; readonly key: string };
  listAppKeys(): AppKeyListing[];
  /** False when no active key has this id. */
  revokeAppKey(id: number): boolean;
  /** The owner of an active key, or null. Compares hashes in constant time. */
  appOfKey(key: string): KeyOwner | null;
  /** A key's limits: its own, or the defaults if it was never given any. */
  appKeyLimits(keyId: number): AppKeyLimits;
  /** Replaces the limits of an active key; false when no active key has this id. */
  setAppKeyLimits(keyId: number, limits: AppKeyLimits): boolean;
  /**
   * The cost of a key's calls over the last 24 hours and the last 30 days
   * before `nowMs`, a call without a cost counted at `reservedCostMicroUsd`.
   */
  keySpend(
    keyId: number,
    nowMs: number,
    reservedCostMicroUsd: number,
  ): { readonly lastDayMicroUsd: number; readonly last30DaysMicroUsd: number };
  /**
   * Records the nonce of an accepted signature until `expiresAt` (seconds);
   * false when it was recorded already. Kept in the file, it survives a
   * restart. Expired nonces are forgotten.
   */
  claimSignatureNonce(nonce: string, expiresAt: number, now: number): boolean;
  /**
   * Records a call about to be sent as started: unknown usage, at the
   * reserved cost against its key's caps, left out of the live balance
   * until it ends (ADR 0034). Returns the started record's id.
   */
  recordCallStart(start: CallStart): number;
  /**
   * Records a call that ended; with `startedId`, in place of its started
   * record, under a new id: the live balance counts it once it ends, as if
   * no started record had been written.
   */
  recordUsage(record: UsageRecord, startedId?: number | null): void;
  /**
   * Ends the calls a stopped gateway left started, as interrupted, dated
   * `at`, when they are found, each under a new id: from then on the live
   * balance and both safety caps count it at its key's reserved cost,
   * however long ago it started. For the gateway as it starts, never while
   * it relays. Returns how many there were, and the oldest start.
   */
  endInterruptedCalls(at: string): InterruptedCalls;
  /** The usage records, oldest first. */
  usageRecords(): UsageRecord[];
  /** The id of the last usage record, 0 without any. */
  lastUsageId(): number;
  /**
   * The calls ended in the next `limit` usage records after id `after`,
   * per app and copy ref, what the admin debits (ADR 0039). A call in
   * flight is left out: it ends under a new id, in a later page.
   */
  endedCalls(page: {
    readonly after: number;
    readonly limit: number;
  }): EndedCallsPage;
  /** The usage of a month (`YYYY-MM`, UTC), per provider and model. */
  monthUsage(month: string): MonthUsage;
  /** Every month with calls, newest first. */
  usageMonths(): UsageMonth[];
  /** The days of a month (`YYYY-MM`, UTC) with calls, oldest first. */
  usageDays(month: string): UsageDay[];
  /** The usage of a month (`YYYY-MM`, UTC), per app, provider and model. */
  monthUsageByApp(month: string): AppModelUsage[];
  /**
   * The copies, newest first, at most `limit`: those of `month` if given,
   * those whose ref holds `ref` if given.
   */
  copyUsage(filter: {
    readonly month?: string;
    readonly ref?: string;
    readonly limit: number;
  }): CopyUsageList;
  /** A consuming app's Ed25519 public key (base64url SPKI). */
  addAppSigningKey(app: string, publicKey: string): { readonly id: number };
  listAppSigningKeys(): AppSigningKeyListing[];
  /** False when no active signing key has this id. */
  revokeAppSigningKey(id: number): boolean;
  /** The active public keys of an app: two during a rotation. */
  appSigningKeys(app: string): string[];
  /**
   * Records that `app` finished a copy, once per copy ref: the cost of the
   * reported attempt's calls is summed now and kept. The same report again
   * gives the same receipt; another attempt or time for the copy, a
   * conflict; an attempt without any call is refused.
   */
  recordConsumptionReport(
    app: string,
    report: ConsumptionReport,
    reportedAt: string,
  ): ConsumptionReportResult;
  /** The reports after id `after`, oldest first, at most `limit`. */
  consumptionReports(page: {
    readonly after: number;
    readonly limit: number;
  }): ConsumptionReportPage;
  /**
   * What the admin debited so far per report's copy, replacing what it sent
   * before: a copy's debits grow as its later calls are debited
   * (ADR 0039). Unknown reports are left out; none is refused.
   */
  recordConsumptionDebits(debits: ConsumptionDebits["debits"]): {
    readonly recorded: number;
    readonly refused: number;
  };
  /**
   * The admin's balances, replacing every earlier one, unless they are not
   * newer (`asOf`) than the last ones: false then, and nothing changes.
   */
  replaceCreditBalances(balances: CreditBalances): boolean;
  /** An app's last balance from the admin, or null if it never sent one. */
  creditBalance(app: string): AdminAppBalance | null;
  /** The reports of `app` the admin has not debited yet. */
  pendingReports(app: string): number;
  /**
   * Keeps a client's state, as sent, if it follows the rules: its version
   * above the one held, by at most the step, and its blocking threshold not
   * under the floor.
   */
  acceptClientState(
    state: ClientState,
    rules: ClientStateRules,
    receivedAt: string,
  ): ClientStateAcceptance;
  /** The state held for each client, by client id. */
  clientStates(): ClientState[];
  /**
   * The state of `app`'s client and what its apps spent since (ADR 0032).
   * While an app moves to another client, two states may name it: the one
   * received last is its client's, and its calls count for that one only.
   */
  clientSpend(app: string): ClientSpend;
  /** What every client's live balance starts from, by client id (ADR 0033). */
  clientSpends(): StateSpend[];
  /** The copies `app` reported in `month` (`YYYY-MM`, UTC), oldest first. */
  statement(app: string, month: string): Statement;
  close(): void;
};

const KEY_PREFIX = "mtr_";
const KEY_PATTERN = /^mtr_[A-Za-z0-9_-]{43}$/;

function hashOf(key: string): Buffer {
  return createHash("sha256").update(key).digest();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_keys (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  key_hash BLOB NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS usage_records (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  app TEXT NOT NULL,
  key_id INTEGER NOT NULL,
  copy_ref TEXT NOT NULL,
  attempt_ref TEXT NOT NULL,
  provider TEXT NOT NULL,
  operation TEXT NOT NULL,
  model TEXT,
  status INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  units INTEGER NOT NULL,
  cost_micro_usd INTEGER,
  price_list_version TEXT NOT NULL,
  usage_unknown INTEGER NOT NULL DEFAULT 0 CHECK (usage_unknown IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS usage_records_by_attempt
  ON usage_records (copy_ref, attempt_ref);
CREATE INDEX IF NOT EXISTS usage_records_by_time ON usage_records (at);
CREATE INDEX IF NOT EXISTS usage_records_by_key_time
  ON usage_records (key_id, at, cost_micro_usd);
CREATE INDEX IF NOT EXISTS usage_records_by_app ON usage_records (app);
CREATE TABLE IF NOT EXISTS app_key_limits (
  key_id INTEGER PRIMARY KEY REFERENCES app_keys (id),
  safety_cap_per_day_micro_usd INTEGER NOT NULL,
  safety_cap_per_30_days_micro_usd INTEGER NOT NULL,
  reserved_cost_per_call_micro_usd INTEGER NOT NULL,
  operations TEXT,
  models TEXT,
  allow_unpriced_models INTEGER NOT NULL CHECK (allow_unpriced_models IN (0, 1)),
  set_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS signature_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS app_signing_keys (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS consumption_reports (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  copy_ref TEXT NOT NULL,
  attempt_ref TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  cost_micro_usd INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  calls_with_unknown_cost INTEGER NOT NULL,
  debited_hundredths INTEGER,
  refunded INTEGER NOT NULL DEFAULT 0,
  UNIQUE (app, copy_ref)
) STRICT;
CREATE INDEX IF NOT EXISTS consumption_reports_by_time
  ON consumption_reports (app, reported_at);
CREATE TABLE IF NOT EXISTS credit_balances (
  app TEXT PRIMARY KEY,
  balance_hundredths INTEGER NOT NULL,
  low_balance_threshold_hundredths INTEGER NOT NULL,
  as_of TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS credit_balances_as_of (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  as_of TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS client_states (
  client_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL,
  balance_hundredths INTEGER NOT NULL,
  blocking_threshold_hundredths INTEGER NOT NULL,
  rate_hundredths_per_million_usd INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  -- The last usage record written before the state was received: the live
  -- balance deducts the records after it (ADR 0032).
  last_usage_id INTEGER NOT NULL DEFAULT 0,
  -- The last usage record whose calls the balance debited, when the admin
  -- names it: the live balance deducts the records after it (ADR 0039).
  debited_through_usage_id INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS client_state_apps (
  client_id INTEGER NOT NULL REFERENCES client_states (client_id),
  app TEXT NOT NULL,
  PRIMARY KEY (client_id, app)
) STRICT;
CREATE INDEX IF NOT EXISTS client_state_apps_by_app
  ON client_state_apps (app, client_id);
`;

type AppKeyLimitsRow = {
  safety_cap_per_day_micro_usd: number;
  safety_cap_per_30_days_micro_usd: number;
  reserved_cost_per_call_micro_usd: number;
  operations: string | null;
  models: string | null;
  allow_unpriced_models: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

type ReportRow = {
  id: number;
  app: string;
  copy_ref: string;
  attempt_ref: string;
  finished_at: string;
  reported_at: string;
  cost_micro_usd: number;
  calls: number;
  calls_with_unknown_cost: number;
  debited_hundredths: number | null;
  refunded: number;
};

/**
 * The totals every usage view shows; a failed call is not a completed 2xx
 * or 3xx, and a call still in flight (started) has not failed yet.
 */
const CALL_TOTALS = `COUNT(*) AS calls,
  SUM(cost_micro_usd IS NULL AND usage_unknown = 0) AS calls_without_price,
  SUM(usage_unknown) AS calls_with_unknown_usage,
  SUM(outcome NOT IN ('completed', 'started') OR status >= 400) AS failed_calls,
  COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd`;

type CallTotalsRow = {
  calls: number;
  calls_without_price: number;
  calls_with_unknown_usage: number;
  failed_calls: number;
  cost_micro_usd: number;
};

function callTotals(row: CallTotalsRow) {
  return {
    calls: row.calls,
    callsWithoutPrice: row.calls_without_price,
    callsWithUnknownUsage: row.calls_with_unknown_usage,
    failedCalls: row.failed_calls,
    costMicroUsd: row.cost_micro_usd,
  };
}

/**
 * A month's records, `?1` its first day and `?2` the next month's (`YYYY-MM`,
 * as {@link monthBounds} gives them): ISO times compare as text, so the
 * range finds them through the time index instead of scanning the table.
 */
const IN_MONTH = "at >= ?1 AND at < ?2";

/** The bounds of a month (`YYYY-MM`, UTC) for {@link IN_MONTH}. */
function monthBounds(month: string): [string, string] {
  const [year = 0, number = 0] = month.split("-").map(Number);
  const next =
    number >= 12
      ? `${String(year + 1).padStart(4, "0")}-01`
      : `${String(year).padStart(4, "0")}-${String(number + 1).padStart(2, "0")}`;
  return [month, next];
}

/**
 * A copy ref that holds `param`, when given; `instr`, not LIKE: `_` is a
 * ref character and a LIKE wildcard.
 */
const REF_HOLDS = (param: string) =>
  `(${param} IS NULL OR instr(copy_ref, ${param}) > 0)`;

/** The copies, newest first, that `where` keeps, at most `limit`. */
function copiesSql(where: string, limit: string): string {
  return `SELECT copy_ref, app, COUNT(DISTINCT attempt_ref) AS attempts,
     ${CALL_TOTALS}, MIN(at) AS first_call_at, MAX(at) AS last_call_at
   FROM usage_records WHERE ${where}
   GROUP BY copy_ref, app ORDER BY last_call_at DESC LIMIT ${limit}`;
}

/** The usage counters of a group of records. */
const USAGE_SUMS = `SUM(input_tokens) AS input_tokens,
  SUM(cached_input_tokens) AS cached_input_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(output_tokens) AS output_tokens, SUM(units) AS units`;

/** The reads of one month, exported for the test of their query plans. */
export const MONTH_SQL = {
  models: `SELECT provider, model, COUNT(*) AS calls,
     SUM(cost_micro_usd IS NULL AND usage_unknown = 0)
       AS calls_without_price,
     SUM(usage_unknown) AS calls_with_unknown_usage,
     ${USAGE_SUMS},
     COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd
   FROM usage_records WHERE ${IN_MONTH}
   GROUP BY provider, model ORDER BY provider, model`,
  priceListVersions: `SELECT DISTINCT price_list_version AS version
   FROM usage_records WHERE ${IN_MONTH} ORDER BY version`,
  days: `SELECT substr(at, 1, 10) AS day, ${CALL_TOTALS}
   FROM usage_records WHERE ${IN_MONTH}
   GROUP BY day ORDER BY day`,
  byApp: `SELECT app, provider, model, ${CALL_TOTALS}, ${USAGE_SUMS}
   FROM usage_records WHERE ${IN_MONTH}
   GROUP BY app, provider, model ORDER BY app, provider, model`,
  copies: copiesSql(`${IN_MONTH} AND ${REF_HOLDS("?3")}`, "?4"),
} as const;

/** The copies of every month whose ref holds `?1`, when given. */
const COPIES_SQL = copiesSql(REF_HOLDS("?1"), "?2");

type UsageRow = {
  at: string;
  app: string;
  key_id: number;
  copy_ref: string;
  attempt_ref: string;
  provider: Provider;
  operation: string;
  model: string | null;
  status: number;
  outcome: CallOutcome;
  duration_ms: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  units: number;
  cost_micro_usd: number | null;
  price_list_version: string;
  usage_unknown: number;
};

/** A file written before `usage_unknown` existed gets the column, at 0. */
function addUsageUnknownColumn(db: Database): void {
  db.transaction(() => {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(usage_records)")
      .all();
    if (columns.some((column) => column.name === "usage_unknown")) return;
    db.run(
      "ALTER TABLE usage_records ADD COLUMN usage_unknown INTEGER NOT NULL DEFAULT 0 CHECK (usage_unknown IN (0, 1))",
    );
  }).immediate();
}

// The order states were received in: by the last usage record before
// each, which a clock set back does not change, then by time.
const receivedOrder = (alias: string) =>
  `(${alias}.last_usage_id, ${alias}.received_at, ${alias}.client_id)`;

/**
 * The state of an app's client: the one whose state named it last. Run
 * before every call, by index only (`client_state_apps_by_app`).
 */
export const CLIENT_STATE_OF_APP_SQL = `SELECT s.* FROM client_states s
  JOIN client_state_apps a ON a.client_id = s.client_id
  WHERE a.app = ?
  ORDER BY s.last_usage_id DESC, s.received_at DESC, s.client_id DESC
  LIMIT 1`;

/** A completed call under 400: what a debit covers (ADR 0039). */
const debitable = (alias: string) =>
  `(${alias}.outcome = 'completed' AND ${alias}.status < 400)`;

/**
 * What a client's apps spent since its state (?1 the client, ?2 the last
 * usage record the state's balance covers, ?3 the default reserved cost),
 * per app and copy ref: the calls of the apps whose last state is the
 * client's, so that an app moving to another client counts for the one
 * whose state named it last. A call recorded without a cost (unknown
 * usage, no price) counts at its key's reserved cost, as against the
 * safety caps (ADR 0024); a call still in flight (started) counts once it
 * ends (ADR 0034). `debitable`: the known cost of the completed calls a
 * debit will cover (ADR 0039). Run before every call: it searches
 * `usage_records_by_app` from the state's record on, so its cost grows
 * with the calls since the last state (ADR 0032).
 */
export const CLIENT_SPEND_SQL = `SELECT
    COALESCE(SUM(COALESCE(u.cost_micro_usd,
      l.reserved_cost_per_call_micro_usd, ?3)), 0) AS spent,
    COALESCE(SUM(CASE WHEN ${debitable("u")} THEN u.cost_micro_usd END), 0)
      AS debitable
  FROM usage_records u LEFT JOIN app_key_limits l ON l.key_id = u.key_id
  WHERE u.id > ?2 AND u.outcome <> 'started'
    AND u.app IN (
      SELECT a.app FROM client_state_apps a
      JOIN client_states s ON s.client_id = a.client_id
      WHERE a.client_id = ?1 AND NOT EXISTS (
        SELECT 1 FROM client_state_apps b
        JOIN client_states t ON t.client_id = b.client_id
        WHERE b.app = a.app AND b.client_id <> a.client_id
          AND ${receivedOrder("t")} > ${receivedOrder("s")}))
  GROUP BY u.app, u.copy_ref`;

/**
 * The calls ended in a range of usage records (?1 after, ?2 through), per
 * app and copy ref, read through the primary key (ADR 0039).
 */
export const ENDED_CALLS_SQL = `SELECT app, copy_ref,
    SUM(${debitable("r")}) AS completed_calls,
    COALESCE(SUM(CASE WHEN ${debitable("r")} THEN cost_micro_usd END), 0)
      AS cost_micro_usd,
    SUM(${debitable("r")} AND cost_micro_usd IS NULL)
      AS completed_calls_with_unknown_cost,
    SUM(NOT ${debitable("r")}) AS failed_calls,
    MAX(at) AS last_ended_at
  FROM usage_records r
  WHERE id > ?1 AND id <= ?2 AND outcome <> 'started'
  GROUP BY app, copy_ref ORDER BY app, copy_ref`;

/**
 * The id of a new usage record, `$floor` its time in microseconds: after the
 * last one, and never below its time. The admin debits calls by id
 * (ADR 0039); a store restored from an earlier backup must not give again
 * an id the admin has debited through.
 */
const NEXT_USAGE_ID = `(SELECT MAX(COALESCE(MAX(id), 0) + 1, $floor)
  FROM usage_records)`;

/** A record's time in microseconds, for {@link NEXT_USAGE_ID}. */
function microsOf(at: string): number {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms * 1000 : 0;
}

/**
 * A file written before ADR 0039 gets, for each client state, the last usage
 * record its balance debited: none, until the admin names it.
 */
function addDebitedThroughUsageIdColumn(db: Database): void {
  db.transaction(() => {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(client_states)")
      .all();
    if (columns.some((column) => column.name === "debited_through_usage_id")) {
      return;
    }
    db.run(
      "ALTER TABLE client_states ADD COLUMN debited_through_usage_id INTEGER",
    );
  }).immediate();
}

/**
 * A file written before the live balance gets the last usage record of each
 * client state: the last one written before the state was received.
 */
function addLastUsageIdColumn(db: Database): void {
  db.transaction(() => {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(client_states)")
      .all();
    if (columns.some((column) => column.name === "last_usage_id")) return;
    db.run(
      "ALTER TABLE client_states ADD COLUMN last_usage_id INTEGER NOT NULL DEFAULT 0",
    );
    db.run(
      `UPDATE client_states SET last_usage_id = (SELECT COALESCE(MAX(id), 0)
         FROM usage_records WHERE at < client_states.received_at)`,
    );
  }).immediate();
}

export function openStore(path: string): Store {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(SCHEMA);
  addUsageUnknownColumn(db);
  addLastUsageIdColumn(db);
  addDebitedThroughUsageIdColumn(db);

  const insertKey = db.query<{ id: number }, [string, Uint8Array, string]>(
    "INSERT INTO app_keys (app, key_hash, created_at) VALUES (?, ?, ?) RETURNING id",
  );
  const activeKeys = db.query<
    { id: number; app: string; key_hash: Uint8Array },
    []
  >("SELECT id, app, key_hash FROM app_keys WHERE revoked_at IS NULL");
  const insertUsage = db.query(
    `INSERT INTO usage_records (id, at, app, key_id, copy_ref, attempt_ref,
       provider, operation, model, status, outcome, duration_ms, input_tokens,
       cached_input_tokens, cache_write_tokens, output_tokens, units,
       usage_unknown, cost_micro_usd, price_list_version)
     VALUES (${NEXT_USAGE_ID}, $at, $app, $key_id, $copy_ref, $attempt_ref,
       $provider, $operation, $model, $status, $outcome, $duration_ms,
       $input_tokens, $cached_input_tokens, $cache_write_tokens,
       $output_tokens, $units, $usage_unknown, $cost_micro_usd,
       $price_list_version)`,
  );

  const deleteStarted = db.query(
    "DELETE FROM usage_records WHERE id = ? AND outcome = 'started'",
  );
  const writeUsage = (record: UsageRecord): number =>
    Number(
      insertUsage.run({
        floor: microsOf(record.at),
        at: record.at,
        app: record.app,
        key_id: record.keyId,
        copy_ref: record.copyRef,
        attempt_ref: record.attemptRef,
        provider: record.provider,
        operation: record.operation,
        model: record.model,
        status: record.status,
        outcome: record.outcome,
        duration_ms: record.durationMs,
        input_tokens: record.usage.inputTokens,
        cached_input_tokens: record.usage.cachedInputTokens,
        cache_write_tokens: record.usage.cacheWriteTokens,
        output_tokens: record.usage.outputTokens,
        units: record.usage.units,
        usage_unknown: record.usageUnknown ? 1 : 0,
        cost_micro_usd: record.costMicroUsd,
        price_list_version: record.priceListVersion,
      }).lastInsertRowid,
    );
  // The new record first: deleting the started one, the last id, first
  // would give its id again, which a state received meanwhile excludes.
  const replaceStarted = db.transaction(
    (record: UsageRecord, startedId: number) => {
      writeUsage(record);
      deleteStarted.run(startedId);
    },
  );
  const startedCalls = db.query<
    { calls: number; oldest_started_at: string | null },
    []
  >(
    `SELECT COUNT(*) AS calls, MIN(at) AS oldest_started_at
     FROM usage_records WHERE outcome = 'started'`,
  );
  // Dated when found, not when started: a call left started for longer
  // than the caps' windows still counts against them (ADR 0034).
  const interruptStarted = db.transaction((at: string): InterruptedCalls => {
    const found = startedCalls.get();
    // Each under the next id, as NEXT_USAGE_ID gives them.
    db.query(
      `INSERT INTO usage_records (id, at, app, key_id, copy_ref, attempt_ref,
         provider, operation, model, status, outcome, duration_ms,
         input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
         units, usage_unknown, cost_micro_usd, price_list_version)
       SELECT (SELECT MAX(COALESCE(MAX(id), 0), ?2 - 1) FROM usage_records)
           + ROW_NUMBER() OVER (ORDER BY id),
         ?1, app, key_id, copy_ref, attempt_ref, provider, operation,
         model, status, 'interrupted', duration_ms, input_tokens,
         cached_input_tokens, cache_write_tokens, output_tokens, units,
         usage_unknown, cost_micro_usd, price_list_version
       FROM usage_records WHERE outcome = 'started' ORDER BY id`,
    ).run(at, microsOf(at));
    db.run("DELETE FROM usage_records WHERE outcome = 'started'");
    return {
      calls: found?.calls ?? 0,
      oldestStartedAt: found?.oldest_started_at ?? null,
    };
  });

  const lastUsageId = db.query<{ last: number | null }, []>(
    "SELECT MAX(id) AS last FROM usage_records",
  );
  const pageEnd = db.query<{ id: number }, [number, number]>(
    "SELECT id FROM usage_records WHERE id > ? ORDER BY id LIMIT 1 OFFSET ?",
  );
  const endedCallsIn = db.query<
    {
      app: string;
      copy_ref: string;
      completed_calls: number;
      cost_micro_usd: number;
      completed_calls_with_unknown_cost: number;
      failed_calls: number;
      last_ended_at: string;
    },
    [number, number]
  >(ENDED_CALLS_SQL);
  // One read, so that the page's end and its calls are of the same moment.
  const readEndedCalls = db.transaction(
    (after: number, limit: number): EndedCallsPage => {
      const end = pageEnd.get(after, limit - 1);
      const throughUsageId =
        end?.id ?? Math.max(after, lastUsageId.get()?.last ?? 0);
      const more = end !== null && pageEnd.get(end.id, 0) !== null;
      return {
        throughUsageId,
        copies: endedCallsIn.all(after, throughUsageId).map((row) => ({
          app: row.app,
          copyRef: row.copy_ref,
          completedCalls: row.completed_calls,
          costMicroUsd: row.cost_micro_usd,
          completedCallsWithUnknownCost: row.completed_calls_with_unknown_cost,
          failedCalls: row.failed_calls,
          lastEndedAt: row.last_ended_at,
        })),
        more,
      };
    },
  );

  const limitsOf = db.query<AppKeyLimitsRow, [number]>(
    "SELECT * FROM app_key_limits WHERE key_id = ?",
  );
  const upsertLimits = db.query(
    `INSERT INTO app_key_limits (key_id, safety_cap_per_day_micro_usd,
       safety_cap_per_30_days_micro_usd, reserved_cost_per_call_micro_usd,
       operations, models, allow_unpriced_models, set_at)
     SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM app_keys
     WHERE id = ?1 AND revoked_at IS NULL
     ON CONFLICT (key_id) DO UPDATE SET
       safety_cap_per_day_micro_usd = excluded.safety_cap_per_day_micro_usd,
       safety_cap_per_30_days_micro_usd = excluded.safety_cap_per_30_days_micro_usd,
       reserved_cost_per_call_micro_usd = excluded.reserved_cost_per_call_micro_usd,
       operations = excluded.operations,
       models = excluded.models,
       allow_unpriced_models = excluded.allow_unpriced_models,
       set_at = excluded.set_at`,
  );
  const spendOfKey = db.query<
    { last_day: number; last_30_days: number },
    [number, string, string, number]
  >(
    `SELECT
       COALESCE(SUM(CASE WHEN at >= ?2 THEN COALESCE(cost_micro_usd, ?4) END), 0)
         AS last_day,
       COALESCE(SUM(COALESCE(cost_micro_usd, ?4)), 0) AS last_30_days
     FROM usage_records WHERE key_id = ?1 AND at >= ?3`,
  );
  const forgetExpiredNonces = db.query(
    "DELETE FROM signature_nonces WHERE expires_at < ?",
  );
  const insertNonce = db.query(
    "INSERT INTO signature_nonces (nonce, expires_at) VALUES (?, ?) ON CONFLICT (nonce) DO NOTHING",
  );
  const claimNonce = db.transaction(
    (nonce: string, expiresAt: number, now: number): boolean => {
      forgetExpiredNonces.run(now);
      return insertNonce.run(nonce, expiresAt).changes === 1;
    },
  );

  const reportOf = db.query<ReportRow, [string, string]>(
    "SELECT * FROM consumption_reports WHERE app = ? AND copy_ref = ?",
  );
  const attemptCost = db.query<
    { calls: number; calls_with_unknown_cost: number; cost_micro_usd: number },
    [string, string, string]
  >(
    `SELECT COUNT(*) AS calls,
       COALESCE(SUM(cost_micro_usd IS NULL), 0) AS calls_with_unknown_cost,
       COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd
     FROM usage_records WHERE app = ? AND copy_ref = ? AND attempt_ref = ?`,
  );
  const insertReport = db.query(
    `INSERT INTO consumption_reports (id, app, copy_ref, attempt_ref,
       finished_at, reported_at, cost_micro_usd, calls, calls_with_unknown_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const lastReportId = db.query<{ last: number | null }, []>(
    "SELECT MAX(id) AS last FROM consumption_reports",
  );
  /**
   * The id of a new report: after the last one, and never below its time
   * in microseconds. The admin pulls reports by id (ADR 0019); a store
   * restored from an earlier backup must not give again an id it gave
   * before, which the admin already holds for another report.
   */
  const nextReportId = (reportedAt: string): number =>
    Math.max(
      (lastReportId.get()?.last ?? 0) + 1,
      Date.parse(reportedAt) * 1000,
    );
  const receiptOf = (row: ReportRow): ConsumptionReceipt => ({
    copyRef: row.copy_ref,
    attemptRef: row.attempt_ref,
    finishedAt: row.finished_at,
    reportedAt: row.reported_at,
  });
  const recordReport = db.transaction(
    (
      app: string,
      report: ConsumptionReport,
      reportedAt: string,
    ): ConsumptionReportResult => {
      const finishedAt = new Date(report.finishedAt).toISOString();
      const known = reportOf.get(app, report.copyRef);
      if (known !== null) {
        if (
          known.attempt_ref !== report.attemptRef ||
          known.finished_at !== finishedAt
        ) {
          return { kind: "conflict" };
        }
        return {
          kind: "recorded",
          replayed: true,
          receipt: receiptOf(known),
          costMicroUsd: known.cost_micro_usd,
          calls: known.calls,
        };
      }
      const cost = attemptCost.get(app, report.copyRef, report.attemptRef);
      if ((cost?.calls ?? 0) === 0) return { kind: "no_calls" };
      insertReport.run(
        nextReportId(reportedAt),
        app,
        report.copyRef,
        report.attemptRef,
        finishedAt,
        reportedAt,
        cost?.cost_micro_usd ?? 0,
        cost?.calls ?? 0,
        cost?.calls_with_unknown_cost ?? 0,
      );
      return {
        kind: "recorded",
        replayed: false,
        receipt: {
          copyRef: report.copyRef,
          attemptRef: report.attemptRef,
          finishedAt,
          reportedAt,
        },
        costMicroUsd: cost?.cost_micro_usd ?? 0,
        calls: cost?.calls ?? 0,
      };
    },
  );
  // The admin's ledger is the reference: a copy's debits grow as its later
  // calls are debited, and a later debit follows a refund (ADR 0039).
  const setDebit = db.query(
    `UPDATE consumption_reports SET debited_hundredths = ?1, refunded = ?2
     WHERE id = ?3`,
  );
  const recordDebits = db.transaction((debits: ConsumptionDebits["debits"]) => {
    let recorded = 0;
    for (const debit of debits) {
      recorded += setDebit.run(
        debit.debitedHundredths,
        debit.refunded ? 1 : 0,
        debit.reportId,
      ).changes;
    }
    return { recorded, refused: 0 };
  });
  const insertBalance = db.query(
    `INSERT INTO credit_balances (app, balance_hundredths,
       low_balance_threshold_hundredths, as_of) VALUES (?, ?, ?, ?)`,
  );
  const balancesAsOf = db.query<{ as_of: string }, []>(
    "SELECT as_of FROM credit_balances_as_of WHERE singleton = 1",
  );
  const replaceBalances = db.transaction((balances: CreditBalances) => {
    const asOf = new Date(balances.asOf).toISOString();
    const last = balancesAsOf.get()?.as_of;
    if (last !== undefined && last >= asOf) return false;
    db.query(
      `INSERT INTO credit_balances_as_of (singleton, as_of) VALUES (1, ?)
       ON CONFLICT (singleton) DO UPDATE SET as_of = excluded.as_of`,
    ).run(asOf);
    db.run("DELETE FROM credit_balances");
    for (const balance of balances.balances) {
      insertBalance.run(
        balance.app,
        balance.balanceHundredths,
        balance.lowBalanceThresholdHundredths,
        asOf,
      );
    }
    return true;
  });

  type ClientStateRow = {
    client_id: number;
    version: number;
    balance_hundredths: number;
    blocking_threshold_hundredths: number;
    rate_hundredths_per_million_usd: number;
    debited_through_usage_id: number | null;
  };
  const appsOfClient = db.query<{ app: string }, [number]>(
    "SELECT app FROM client_state_apps WHERE client_id = ? ORDER BY app",
  );
  const clientStateOf = (row: ClientStateRow): ClientState => ({
    clientId: row.client_id,
    version: row.version,
    balanceHundredths: row.balance_hundredths,
    blockingThresholdHundredths: row.blocking_threshold_hundredths,
    rateHundredthsPerMillionUsd: row.rate_hundredths_per_million_usd,
    apps: appsOfClient.all(row.client_id).map((app) => app.app),
    ...(row.debited_through_usage_id !== null && {
      debitedThroughUsageId: row.debited_through_usage_id,
    }),
  });
  const heldClientState = db.query<ClientStateRow, [number]>(
    "SELECT * FROM client_states WHERE client_id = ?",
  );
  const acceptClientState = db.transaction(
    (state: ClientState, rules: ClientStateRules, receivedAt: string) => {
      const row = heldClientState.get(state.clientId);
      const held = row === null ? null : clientStateOf(row);
      const heldVersion = held?.version ?? 0;
      if (held !== null && state.version <= heldVersion) {
        return { kind: "stale", held } as const;
      }
      // A forged huge version would lock the admin out.
      if (state.version - heldVersion > rules.maxVersionStep) {
        return { kind: "too_far", held } as const;
      }
      // A typo or a leaked signing key must not open a large overdraft.
      if (state.blockingThresholdHundredths < rules.thresholdFloorHundredths) {
        return { kind: "under_floor", held } as const;
      }
      db.query(
        `INSERT INTO client_states (client_id, version, balance_hundredths,
           blocking_threshold_hundredths, rate_hundredths_per_million_usd,
           received_at, last_usage_id, debited_through_usage_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6,
           (SELECT COALESCE(MAX(id), 0) FROM usage_records), ?7)
         ON CONFLICT (client_id) DO UPDATE SET version = ?2,
           balance_hundredths = ?3, blocking_threshold_hundredths = ?4,
           rate_hundredths_per_million_usd = ?5, received_at = ?6,
           last_usage_id = excluded.last_usage_id,
           debited_through_usage_id = ?7`,
      ).run(
        state.clientId,
        state.version,
        state.balanceHundredths,
        state.blockingThresholdHundredths,
        state.rateHundredthsPerMillionUsd,
        receivedAt,
        state.debitedThroughUsageId ?? null,
      );
      db.query("DELETE FROM client_state_apps WHERE client_id = ?").run(
        state.clientId,
      );
      const addApp = db.query(
        "INSERT INTO client_state_apps (client_id, app) VALUES (?, ?)",
      );
      for (const app of state.apps) addApp.run(state.clientId, app);
      return { kind: "accepted" } as const;
    },
  );

  const stateOfApp = db.query<
    ClientStateRow & { received_at: string; last_usage_id: number },
    [string]
  >(CLIENT_STATE_OF_APP_SQL);
  const spentSince = db.query<
    { spent: number; debitable: number },
    [number, number, number]
  >(CLIENT_SPEND_SQL);
  const allStatesReceived = db.query<
    ClientStateRow & { received_at: string; last_usage_id: number },
    []
  >("SELECT * FROM client_states ORDER BY client_id");
  const stateSpendOf = (
    row: ClientStateRow & { received_at: string; last_usage_id: number },
  ): StateSpend => {
    // The calls after the last record the state's balance debited; without
    // one, those ended after it was received.
    const copies = spentSince.all(
      row.client_id,
      row.debited_through_usage_id ?? row.last_usage_id,
      DEFAULT_APP_KEY_LIMITS.reservedCostPerCallMicroUsd,
    );
    return {
      kind: "state",
      state: clientStateOf(row),
      receivedAt: row.received_at,
      spentMicroUsd: copies.reduce((sum, copy) => sum + copy.spent, 0),
      copiesMicroUsd: copies
        .map((copy) => copy.debitable)
        .filter((cost) => cost > 0),
    };
  };
  const attachedInBalances = db.query<{ app: string }, [string]>(
    "SELECT app FROM credit_balances WHERE app = ?",
  );

  return {
    addAppKey(app) {
      const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const row = insertKey.get(app, hashOf(key), new Date().toISOString());
      if (row === null) throw new Error("the key was not stored");
      return { id: row.id, key };
    },
    listAppKeys() {
      return db
        .query<
          { id: number; app: string; created_at: string; revoked_at: string },
          []
        >("SELECT id, app, created_at, revoked_at FROM app_keys ORDER BY id")
        .all()
        .map((row) => ({
          id: row.id,
          app: row.app,
          createdAt: row.created_at,
          revokedAt: row.revoked_at,
        }));
    },
    revokeAppKey(id) {
      const result = db
        .query(
          "UPDATE app_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(new Date().toISOString(), id);
      return result.changes === 1;
    },
    appOfKey(key) {
      if (!KEY_PATTERN.test(key)) return null;
      const presented = hashOf(key);
      let owner: KeyOwner | null = null;
      // Every active key is compared, so the time does not tell which matched.
      for (const row of activeKeys.all()) {
        const stored = Buffer.from(row.key_hash);
        if (
          stored.length === presented.length &&
          timingSafeEqual(stored, presented)
        ) {
          owner = { keyId: row.id, app: row.app };
        }
      }
      return owner;
    },
    appKeyLimits(keyId) {
      const row = limitsOf.get(keyId);
      if (row === null) return DEFAULT_APP_KEY_LIMITS;
      return appKeyLimitsSchema.parse({
        safetyCapPerDayMicroUsd: row.safety_cap_per_day_micro_usd,
        safetyCapPer30DaysMicroUsd: row.safety_cap_per_30_days_micro_usd,
        reservedCostPerCallMicroUsd: row.reserved_cost_per_call_micro_usd,
        operations: row.operations === null ? null : JSON.parse(row.operations),
        models: row.models === null ? null : JSON.parse(row.models),
        allowUnpricedModels: row.allow_unpriced_models === 1,
      });
    },
    setAppKeyLimits(keyId, limits) {
      return (
        upsertLimits.run(
          keyId,
          limits.safetyCapPerDayMicroUsd,
          limits.safetyCapPer30DaysMicroUsd,
          limits.reservedCostPerCallMicroUsd,
          limits.operations === null ? null : JSON.stringify(limits.operations),
          limits.models === null ? null : JSON.stringify(limits.models),
          limits.allowUnpricedModels ? 1 : 0,
          new Date().toISOString(),
        ).changes === 1
      );
    },
    keySpend(keyId, nowMs, reservedCostMicroUsd) {
      const row = spendOfKey.get(
        keyId,
        new Date(nowMs - DAY_MS).toISOString(),
        new Date(nowMs - 30 * DAY_MS).toISOString(),
        reservedCostMicroUsd,
      );
      return {
        lastDayMicroUsd: row?.last_day ?? 0,
        last30DaysMicroUsd: row?.last_30_days ?? 0,
      };
    },
    claimSignatureNonce(nonce, expiresAt, now) {
      return claimNonce.immediate(nonce, expiresAt, now);
    },
    recordCallStart(start) {
      return writeUsage({
        ...start,
        status: 0,
        outcome: "started",
        durationMs: 0,
        usage: NO_USAGE,
        usageUnknown: true,
        costMicroUsd: null,
      });
    },
    recordUsage(record, startedId) {
      if (startedId === undefined || startedId === null) writeUsage(record);
      else replaceStarted.immediate(record, startedId);
    },
    endInterruptedCalls(at) {
      return interruptStarted.immediate(at);
    },
    lastUsageId() {
      return lastUsageId.get()?.last ?? 0;
    },
    endedCalls({ after, limit }) {
      return readEndedCalls.deferred(after, limit);
    },
    usageRecords() {
      return db
        .query<UsageRow, []>("SELECT * FROM usage_records ORDER BY id")
        .all()
        .map((row) => ({
          at: row.at,
          app: row.app,
          keyId: row.key_id,
          copyRef: row.copy_ref,
          attemptRef: row.attempt_ref,
          provider: row.provider,
          operation: row.operation,
          model: row.model,
          status: row.status,
          outcome: row.outcome,
          durationMs: row.duration_ms,
          usage: {
            inputTokens: row.input_tokens,
            cachedInputTokens: row.cached_input_tokens,
            cacheWriteTokens: row.cache_write_tokens,
            outputTokens: row.output_tokens,
            units: row.units,
          },
          usageUnknown: row.usage_unknown === 1,
          costMicroUsd: row.cost_micro_usd,
          priceListVersion: row.price_list_version,
        }));
    },
    monthUsage(month) {
      const bounds = monthBounds(month);
      const models = db
        .query<
          {
            provider: Provider;
            model: string | null;
            calls: number;
            calls_without_price: number;
            calls_with_unknown_usage: number;
            input_tokens: number;
            cached_input_tokens: number;
            cache_write_tokens: number;
            output_tokens: number;
            units: number;
            cost_micro_usd: number;
          },
          [string, string]
        >(MONTH_SQL.models)
        .all(...bounds)
        .map((row) => ({
          provider: row.provider,
          model: row.model,
          calls: row.calls,
          callsWithoutPrice: row.calls_without_price,
          callsWithUnknownUsage: row.calls_with_unknown_usage,
          usage: {
            inputTokens: row.input_tokens,
            cachedInputTokens: row.cached_input_tokens,
            cacheWriteTokens: row.cache_write_tokens,
            outputTokens: row.output_tokens,
            units: row.units,
          },
          costMicroUsd: row.cost_micro_usd,
        }));
      const priceListVersions = db
        .query<{ version: string }, [string, string]>(
          MONTH_SQL.priceListVersions,
        )
        .all(...bounds)
        .map((row) => row.version);
      return { models, priceListVersions };
    },
    usageMonths() {
      return db
        .query<CallTotalsRow & { month: string }, []>(
          `SELECT substr(at, 1, 7) AS month, ${CALL_TOTALS}
           FROM usage_records GROUP BY month ORDER BY month DESC`,
        )
        .all()
        .map((row) => ({ month: row.month, ...callTotals(row) }));
    },
    usageDays(month) {
      return db
        .query<CallTotalsRow & { day: string }, [string, string]>(
          MONTH_SQL.days,
        )
        .all(...monthBounds(month))
        .map((row) => ({ day: row.day, ...callTotals(row) }));
    },
    monthUsageByApp(month) {
      return db
        .query<
          CallTotalsRow & {
            app: string;
            provider: Provider;
            model: string | null;
            input_tokens: number;
            cached_input_tokens: number;
            cache_write_tokens: number;
            output_tokens: number;
            units: number;
          },
          [string, string]
        >(MONTH_SQL.byApp)
        .all(...monthBounds(month))
        .map((row) => ({
          app: row.app,
          provider: row.provider,
          model: row.model,
          ...callTotals(row),
          usage: {
            inputTokens: row.input_tokens,
            cachedInputTokens: row.cached_input_tokens,
            cacheWriteTokens: row.cache_write_tokens,
            outputTokens: row.output_tokens,
            units: row.units,
          },
        }));
    },
    copyUsage({ month, ref, limit }) {
      type CopyRow = CallTotalsRow & {
        copy_ref: string;
        app: string;
        attempts: number;
        first_call_at: string;
        last_call_at: string;
      };
      const rows =
        month === undefined
          ? db
              .query<CopyRow, [string | null, number]>(COPIES_SQL)
              .all(ref ?? null, limit + 1)
          : db
              .query<CopyRow, [string, string, string | null, number]>(
                MONTH_SQL.copies,
              )
              .all(...monthBounds(month), ref ?? null, limit + 1);
      return {
        copies: rows.slice(0, limit).map((row) => ({
          copyRef: row.copy_ref,
          app: row.app,
          attempts: row.attempts,
          ...callTotals(row),
          firstCallAt: row.first_call_at,
          lastCallAt: row.last_call_at,
        })),
        truncated: rows.length > limit,
      };
    },
    addAppSigningKey(app, publicKey) {
      const row = db
        .query<{ id: number }, [string, string, string]>(
          `INSERT INTO app_signing_keys (app, public_key, created_at)
           VALUES (?, ?, ?) RETURNING id`,
        )
        .get(app, publicKey, new Date().toISOString());
      if (row === null) throw new Error("the signing key was not stored");
      return { id: row.id };
    },
    listAppSigningKeys() {
      return db
        .query<
          {
            id: number;
            app: string;
            public_key: string;
            created_at: string;
            revoked_at: string | null;
          },
          []
        >("SELECT * FROM app_signing_keys ORDER BY id")
        .all()
        .map((row) => ({
          id: row.id,
          app: row.app,
          publicKey: row.public_key,
          createdAt: row.created_at,
          revokedAt: row.revoked_at,
        }));
    },
    revokeAppSigningKey(id) {
      return (
        db
          .query(
            "UPDATE app_signing_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
          )
          .run(new Date().toISOString(), id).changes === 1
      );
    },
    appSigningKeys(app) {
      return db
        .query<{ public_key: string }, [string]>(
          "SELECT public_key FROM app_signing_keys WHERE app = ? AND revoked_at IS NULL",
        )
        .all(app)
        .map((row) => row.public_key);
    },
    recordConsumptionReport(app, report, reportedAt) {
      return recordReport.immediate(app, report, reportedAt);
    },
    consumptionReports({ after, limit }) {
      const rows = db
        .query<ReportRow, [number, number]>(
          "SELECT * FROM consumption_reports WHERE id > ? ORDER BY id LIMIT ?",
        )
        .all(after, limit + 1);
      return {
        reports: rows.slice(0, limit).map((row) => ({
          id: row.id,
          app: row.app,
          copyRef: row.copy_ref,
          attemptRef: row.attempt_ref,
          finishedAt: row.finished_at,
          reportedAt: row.reported_at,
          costMicroUsd: row.cost_micro_usd,
          calls: row.calls,
          callsWithUnknownCost: row.calls_with_unknown_cost,
        })),
        more: rows.length > limit,
      };
    },
    recordConsumptionDebits(debits) {
      return recordDebits.immediate(debits);
    },
    replaceCreditBalances(balances) {
      return replaceBalances.immediate(balances);
    },
    creditBalance(app) {
      const row = db
        .query<
          {
            balance_hundredths: number;
            low_balance_threshold_hundredths: number;
            as_of: string;
          },
          [string]
        >(
          `SELECT balance_hundredths, low_balance_threshold_hundredths, as_of
           FROM credit_balances WHERE app = ?`,
        )
        .get(app);
      if (row === null) return null;
      return {
        balanceHundredths: row.balance_hundredths,
        lowBalanceThresholdHundredths: row.low_balance_threshold_hundredths,
        asOf: row.as_of,
      };
    },
    pendingReports(app) {
      return (
        db
          .query<{ pending: number }, [string]>(
            `SELECT COUNT(*) AS pending FROM consumption_reports
             WHERE app = ? AND debited_hundredths IS NULL`,
          )
          .get(app)?.pending ?? 0
      );
    },
    acceptClientState(state, rules, receivedAt) {
      return acceptClientState.immediate(state, rules, receivedAt);
    },
    clientStates() {
      return db
        .query<ClientStateRow, []>(
          "SELECT * FROM client_states ORDER BY client_id",
        )
        .all()
        .map(clientStateOf);
    },
    clientSpend(app) {
      const row = stateOfApp.get(app);
      if (row === null) {
        // Until the admin has sent its balances, an app may be attached.
        const attached =
          balancesAsOf.get() === null || attachedInBalances.get(app) !== null;
        return { kind: attached ? "no_state" : "not_attached" };
      }
      return stateSpendOf(row);
    },
    clientSpends() {
      return allStatesReceived.all().map(stateSpendOf);
    },
    statement(app, month) {
      const rows = db
        .query<ReportRow, [string, string]>(
          `SELECT * FROM consumption_reports
           WHERE app = ? AND substr(reported_at, 1, 7) = ?
           ORDER BY reported_at, id`,
        )
        .all(app, month);
      return {
        app,
        month,
        lines: rows.map((row) => ({
          ...receiptOf(row),
          debitedHundredths: row.debited_hundredths,
          refunded: row.refunded === 1,
        })),
        debitedHundredths: rows.reduce(
          (sum, row) =>
            row.refunded === 1 ? sum : sum + (row.debited_hundredths ?? 0),
          0,
        ),
      };
    },
    close() {
      db.close();
    },
  };
}

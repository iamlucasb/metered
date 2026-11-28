import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AppModelUsage,
  CopyUsageList,
  Provider,
  UsageMonth,
} from "@metered/protocol";
import type { Usage } from "./pricing";

/** The app an app key belongs to. */
export type KeyOwner = { readonly keyId: number; readonly app: string };

/** An app key as listed: never the key, never its hash. */
export type AppKeyListing = {
  readonly id: number;
  readonly app: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
};

/** How a relayed call ended, for the gateway. */
export type CallOutcome =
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
  recordUsage(record: UsageRecord): void;
  /** The usage records, oldest first. */
  usageRecords(): UsageRecord[];
  /** The usage of a month (`YYYY-MM`, UTC), per provider and model. */
  monthUsage(month: string): MonthUsage;
  /** Every month with calls, newest first. */
  usageMonths(): UsageMonth[];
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
`;

/** The totals every usage view shows; a failed call is not a completed 2xx or 3xx. */
const CALL_TOTALS = `COUNT(*) AS calls,
  SUM(cost_micro_usd IS NULL AND usage_unknown = 0) AS calls_without_price,
  SUM(usage_unknown) AS calls_with_unknown_usage,
  SUM(outcome <> 'completed' OR status >= 400) AS failed_calls,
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

export function openStore(path: string): Store {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(SCHEMA);
  addUsageUnknownColumn(db);

  const insertKey = db.query<{ id: number }, [string, Uint8Array, string]>(
    "INSERT INTO app_keys (app, key_hash, created_at) VALUES (?, ?, ?) RETURNING id",
  );
  const activeKeys = db.query<
    { id: number; app: string; key_hash: Uint8Array },
    []
  >("SELECT id, app, key_hash FROM app_keys WHERE revoked_at IS NULL");
  const insertUsage = db.query(
    `INSERT INTO usage_records (at, app, key_id, copy_ref, attempt_ref, provider,
       operation, model, status, outcome, duration_ms, input_tokens,
       cached_input_tokens, cache_write_tokens, output_tokens, units,
       usage_unknown, cost_micro_usd, price_list_version)
     VALUES ($at, $app, $key_id, $copy_ref, $attempt_ref, $provider,
       $operation, $model, $status, $outcome, $duration_ms, $input_tokens,
       $cached_input_tokens, $cache_write_tokens, $output_tokens, $units,
       $usage_unknown, $cost_micro_usd, $price_list_version)`,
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
    recordUsage(record) {
      insertUsage.run({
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
      });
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
          [string]
        >(
          `SELECT provider, model, COUNT(*) AS calls,
             SUM(cost_micro_usd IS NULL AND usage_unknown = 0)
               AS calls_without_price,
             SUM(usage_unknown) AS calls_with_unknown_usage,
             SUM(input_tokens) AS input_tokens,
             SUM(cached_input_tokens) AS cached_input_tokens,
             SUM(cache_write_tokens) AS cache_write_tokens,
             SUM(output_tokens) AS output_tokens,
             SUM(units) AS units,
             COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd
           FROM usage_records WHERE substr(at, 1, 7) = ?
           GROUP BY provider, model ORDER BY provider, model`,
        )
        .all(month)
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
        .query<{ version: string }, [string]>(
          `SELECT DISTINCT price_list_version AS version FROM usage_records
           WHERE substr(at, 1, 7) = ? ORDER BY version`,
        )
        .all(month)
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
          [string]
        >(
          `SELECT app, provider, model, ${CALL_TOTALS},
             SUM(input_tokens) AS input_tokens,
             SUM(cached_input_tokens) AS cached_input_tokens,
             SUM(cache_write_tokens) AS cache_write_tokens,
             SUM(output_tokens) AS output_tokens,
             SUM(units) AS units
           FROM usage_records WHERE substr(at, 1, 7) = ?
           GROUP BY app, provider, model ORDER BY app, provider, model`,
        )
        .all(month)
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
      // `instr`, not LIKE: `_` is a ref character and a LIKE wildcard.
      const rows = db
        .query<
          CallTotalsRow & {
            copy_ref: string;
            app: string;
            attempts: number;
            first_call_at: string;
            last_call_at: string;
          },
          [string | null, string | null, number]
        >(
          `SELECT copy_ref, app, COUNT(DISTINCT attempt_ref) AS attempts,
             ${CALL_TOTALS}, MIN(at) AS first_call_at, MAX(at) AS last_call_at
           FROM usage_records
           WHERE (?1 IS NULL OR substr(at, 1, 7) = ?1)
             AND (?2 IS NULL OR instr(copy_ref, ?2) > 0)
           GROUP BY copy_ref, app ORDER BY last_call_at DESC LIMIT ?3`,
        )
        .all(month ?? null, ref ?? null, limit + 1);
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
    close() {
      db.close();
    },
  };
}

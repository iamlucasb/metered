import type { Database } from "bun:sqlite";
import { migrate } from "../admin-database";

/**
 * The tables of the clients and their credit ledger (ADR 0018, ADR 0020),
 * in the admin's own file. Steps are only ever appended. Amounts are
 * integers: hundredths of a credit, micro-dollars, micro-euros, cents,
 * thousandths for the cost multiple. Versions (rates, prices) and ledger
 * movements are append-only; an invoice only changes to be marked paid.
 * Exported for the tests of a file written before the last steps.
 */
export const BILLING_MIGRATIONS: readonly string[] = [
  `
CREATE TABLE clients (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  billing_email TEXT NOT NULL,
  notes TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  low_balance_threshold_hundredths INTEGER NOT NULL
    CHECK (low_balance_threshold_hundredths >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE client_apps (
  app TEXT PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  attached_at TEXT NOT NULL
) STRICT;

CREATE TABLE client_prices (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  from_at TEXT NOT NULL,
  cost_multiple_thousandths INTEGER NOT NULL
    CHECK (cost_multiple_thousandths > 0),
  credit_price_micro_eur INTEGER NOT NULL CHECK (credit_price_micro_eur > 0)
) STRICT;
CREATE INDEX client_prices_by_time ON client_prices (client_id, from_at);

CREATE TABLE exchange_rates (
  id INTEGER PRIMARY KEY,
  from_at TEXT NOT NULL,
  micro_eur_per_usd INTEGER NOT NULL CHECK (micro_eur_per_usd > 0)
) STRICT;
CREATE INDEX exchange_rates_by_time ON exchange_rates (from_at);

CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  number TEXT NOT NULL UNIQUE,
  issued_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  credits_hundredths INTEGER NOT NULL CHECK (credits_hundredths > 0),
  paid_on TEXT,
  recorded_at TEXT NOT NULL
) STRICT;

CREATE TABLE credit_notes (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  number TEXT NOT NULL UNIQUE,
  issued_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  credits_hundredths INTEGER NOT NULL CHECK (credits_hundredths > 0),
  recorded_at TEXT NOT NULL
) STRICT;

CREATE TABLE consumption_reports (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  copy_ref TEXT NOT NULL,
  attempt_ref TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  cost_micro_usd INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  calls_with_unknown_cost INTEGER NOT NULL,
  -- What the gateway last got of its debit: hundredths, and 1 if refunded.
  pushed_state TEXT,
  UNIQUE (app, copy_ref)
) STRICT;

CREATE TABLE ledger_movements (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  kind TEXT NOT NULL
    CHECK (kind IN ('grant', 'debit', 'refund', 'adjustment', 'credit_note')),
  hundredths INTEGER NOT NULL,
  at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  note TEXT,
  invoice_id INTEGER UNIQUE REFERENCES invoices (id),
  credit_note_id INTEGER UNIQUE REFERENCES credit_notes (id),
  report_id INTEGER UNIQUE REFERENCES consumption_reports (id),
  refunded_movement_id INTEGER UNIQUE REFERENCES ledger_movements (id),
  micro_eur_per_usd INTEGER,
  cost_multiple_thousandths INTEGER,
  credit_price_micro_eur INTEGER
) STRICT;
CREATE INDEX ledger_movements_by_client ON ledger_movements (client_id, at);

CREATE TABLE reminders (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice_30', 'invoice_45',
    'invoice_60', 'low_balance', 'zero_balance')),
  invoice_id INTEGER REFERENCES invoices (id),
  balance_hundredths INTEGER,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) STRICT;
CREATE UNIQUE INDEX reminders_once_per_invoice
  ON reminders (invoice_id, kind) WHERE invoice_id IS NOT NULL;

CREATE TRIGGER ledger_movements_append_only_update
  BEFORE UPDATE ON ledger_movements
  BEGIN SELECT RAISE(ABORT, 'ledger movements are append-only'); END;
CREATE TRIGGER ledger_movements_append_only_delete
  BEFORE DELETE ON ledger_movements
  BEGIN SELECT RAISE(ABORT, 'ledger movements are append-only'); END;
CREATE TRIGGER client_prices_append_only_update
  BEFORE UPDATE ON client_prices
  BEGIN SELECT RAISE(ABORT, 'price versions are append-only'); END;
CREATE TRIGGER client_prices_append_only_delete
  BEFORE DELETE ON client_prices
  BEGIN SELECT RAISE(ABORT, 'price versions are append-only'); END;
CREATE TRIGGER exchange_rates_append_only_update
  BEFORE UPDATE ON exchange_rates
  BEGIN SELECT RAISE(ABORT, 'exchange rates are append-only'); END;
CREATE TRIGGER exchange_rates_append_only_delete
  BEFORE DELETE ON exchange_rates
  BEGIN SELECT RAISE(ABORT, 'exchange rates are append-only'); END;
CREATE TRIGGER invoices_only_paid_changes
  BEFORE UPDATE OF client_id, number, issued_on, amount_cents,
    credits_hundredths ON invoices
  BEGIN SELECT RAISE(ABORT, 'an invoice only changes to be marked paid'); END;
CREATE TRIGGER invoices_kept
  BEFORE DELETE ON invoices
  BEGIN SELECT RAISE(ABORT, 'invoices are kept'); END;
CREATE TRIGGER credit_notes_kept
  BEFORE UPDATE ON credit_notes
  BEGIN SELECT RAISE(ABORT, 'credit notes are kept as recorded'); END;
CREATE TRIGGER credit_notes_kept_delete
  BEFORE DELETE ON credit_notes
  BEGIN SELECT RAISE(ABORT, 'credit notes are kept as recorded'); END;
`,
  // A report with calls of unknown cost waits until the operator accepts to
  // debit its known cost (ADR 0019).
  "ALTER TABLE consumption_reports ADD COLUMN known_cost_accepted_at TEXT",
  // A report of the gateway that disagrees with one the ledger holds, under
  // its id or its copy (a store restored on one side): kept apart, never
  // debited, until the operator compares the two stores (ADR 0019).
  `CREATE TABLE report_conflicts (
  report_id INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  copy_ref TEXT NOT NULL,
  detected_at TEXT NOT NULL
) STRICT`,
  // A credit note may cancel an invoice, in full or in part (ADR 0029); a
  // reminder queued for an invoice no longer due is withdrawn, never sent.
  `ALTER TABLE credit_notes ADD COLUMN invoice_id INTEGER REFERENCES invoices (id);
CREATE INDEX credit_notes_by_invoice ON credit_notes (invoice_id);
ALTER TABLE reminders ADD COLUMN withdrawn_at TEXT;`,
  // The blocking threshold the gateway refuses calls under, possibly
  // negative (an overdraft); 0 for the clients created before it (ADR 0031).
  `ALTER TABLE clients ADD COLUMN blocking_threshold_hundredths INTEGER NOT NULL
  DEFAULT 0;`,
  // The last version of each client's state and what the gateway said of
  // it (ADR 0031): `state` is its JSON without the version; a null
  // `confirmed_at` is a change pending on the gateway.
  `CREATE TABLE client_states (
  client_id INTEGER PRIMARY KEY REFERENCES clients (id),
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL,
  versioned_at TEXT NOT NULL,
  confirmed_at TEXT,
  refusal TEXT CHECK (refusal IN ('needs_restart', 'under_floor')),
  gateway_version INTEGER
) STRICT`,
  // Balance alerts follow the blocking threshold (ADR 0033): two new kinds
  // of reminder, the thresholds a balance alert crossed, and each client's
  // last balance level, which a mail goes out on changing. `zero_balance`
  // stays for the reminders queued before.
  `CREATE TABLE reminders_new (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients (id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice_30', 'invoice_45',
    'invoice_60', 'low_balance', 'zero_balance', 'threshold_reached',
    'credits_restored')),
  invoice_id INTEGER REFERENCES invoices (id),
  balance_hundredths INTEGER,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  withdrawn_at TEXT,
  low_threshold_hundredths INTEGER,
  blocking_threshold_hundredths INTEGER
) STRICT;
INSERT INTO reminders_new (id, client_id, kind, invoice_id,
    balance_hundredths, created_at, sent_at, attempts, last_error,
    withdrawn_at)
  SELECT id, client_id, kind, invoice_id, balance_hundredths, created_at,
    sent_at, attempts, last_error, withdrawn_at FROM reminders;
DROP TABLE reminders;
ALTER TABLE reminders_new RENAME TO reminders;
CREATE UNIQUE INDEX reminders_once_per_invoice
  ON reminders (invoice_id, kind) WHERE invoice_id IS NOT NULL;
CREATE TABLE balance_levels (
  client_id INTEGER PRIMARY KEY REFERENCES clients (id),
  level TEXT NOT NULL CHECK (level IN ('clear', 'low', 'blocked')),
  changed_at TEXT NOT NULL
) STRICT;`,
  // A rate comes from the operator or from the ECB's daily reference rates,
  // with the ECB's day (ADR 0036); the rates before were set by hand.
  `ALTER TABLE exchange_rates ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
  CHECK (source IN ('manual', 'ecb'));
ALTER TABLE exchange_rates ADD COLUMN rate_date TEXT
  CHECK ((source = 'ecb') = (rate_date IS NOT NULL));`,
  // Every page sums each client's movements (the sidebar's balances): from
  // this index alone, without reading the movements.
  `CREATE INDEX ledger_movements_balance
  ON ledger_movements (client_id, hundredths);`,
  // Debits follow the calls (ADR 0039): each sync reads the calls ended in
  // the gateway's usage records after the last one it read, per app and
  // copy ref, and debits each copy's completed calls once. The first pull
  // is the cutover: no call, the last record then, and the last report
  // held, the last one debited per report.
  `CREATE TABLE call_pulls (
  through_usage_id INTEGER PRIMARY KEY,
  after_usage_id INTEGER UNIQUE,
  last_report_id INTEGER,
  pulled_at TEXT NOT NULL,
  CHECK ((after_usage_id IS NULL) = (last_report_id IS NOT NULL)),
  CHECK (after_usage_id IS NULL OR through_usage_id > after_usage_id)
) STRICT;
CREATE UNIQUE INDEX call_pulls_one_cutover ON call_pulls ((after_usage_id IS NULL))
  WHERE after_usage_id IS NULL;
CREATE TABLE copy_calls (
  id INTEGER PRIMARY KEY,
  through_usage_id INTEGER NOT NULL REFERENCES call_pulls (through_usage_id),
  app TEXT NOT NULL,
  copy_ref TEXT NOT NULL,
  calls INTEGER NOT NULL CHECK (calls >= 0),
  cost_micro_usd INTEGER NOT NULL CHECK (cost_micro_usd >= 0),
  calls_with_unknown_cost INTEGER NOT NULL CHECK (calls_with_unknown_cost >= 0),
  failed_calls INTEGER NOT NULL CHECK (failed_calls >= 0),
  last_ended_at TEXT NOT NULL,
  known_cost_accepted_at TEXT,
  -- 1 until debited: completed calls not debited yet, an index aid only.
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  UNIQUE (through_usage_id, app, copy_ref)
) STRICT;
CREATE INDEX copy_calls_by_copy ON copy_calls (app, copy_ref, through_usage_id);
CREATE INDEX copy_calls_by_app ON copy_calls (app, through_usage_id);
CREATE INDEX copy_calls_pending ON copy_calls (id) WHERE pending = 1;
ALTER TABLE ledger_movements ADD COLUMN copy_calls_id INTEGER
  REFERENCES copy_calls (id);
CREATE UNIQUE INDEX ledger_movements_by_copy_calls
  ON ledger_movements (copy_calls_id) WHERE copy_calls_id IS NOT NULL;`,
];

/** Creates or updates the billing tables. */
export function migrateBilling(db: Database): void {
  migrate(db, "billing", BILLING_MIGRATIONS);
}

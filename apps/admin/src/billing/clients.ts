import type { Database } from "bun:sqlite";
import type { AuditLog } from "../audit-log";
import { migrateBilling } from "./billing-schema";
import type { DebitPricing } from "./credit-math";

/** What the operator types about a client. */
export type ClientInput = {
  readonly name: string;
  /** Where reminders and balance alerts go. */
  readonly billingEmail: string;
  readonly notes: string;
  /** A balance alert goes out when the balance falls under it. */
  readonly lowBalanceThresholdHundredths: number;
  /**
   * The gateway refuses the client's calls under it (ADR 0031); it may be
   * negative, an overdraft, down to the configured floor.
   */
  readonly blockingThresholdHundredths: number;
  readonly active: boolean;
};

export type ClientRecord = ClientInput & {
  readonly id: number;
  /** The apps whose copies the client is debited for. */
  readonly apps: string[];
  readonly createdAt: string;
};

/** A client's price, in force from `fromAt` until the next version. */
export type ClientPrice = {
  readonly id: number;
  readonly fromAt: string;
  readonly costMultipleThousandths: number;
  readonly creditPriceMicroEur: number;
};

/** Where a USD → EUR rate comes from: the operator, or the ECB (ADR 0036). */
export type ExchangeRateSource =
  | { readonly kind: "manual" }
  | {
      readonly kind: "ecb";
      /** The ECB's day the rate is the reference of, `YYYY-MM-DD`. */
      readonly rateDate: string;
    };

/** The USD → EUR rate in force from `fromAt` until the next version. */
export type ExchangeRate = {
  readonly id: number;
  /** When the version was recorded, never backdated: it applies from then. */
  readonly fromAt: string;
  readonly microEurPerUsd: number;
  readonly source: ExchangeRateSource["kind"];
  /** The ECB's day of an ECB rate; null for a rate set by hand. */
  readonly rateDate: string | null;
};

/**
 * The clients an operator bills, the apps each one is debited for, and how
 * their copies are priced (ADR 0018): the client's multiple of real cost and
 * credit price, and the USD → EUR rate, each versioned. A version is in force
 * from the moment it is set; earlier versions are kept. Every change goes to
 * the audit log.
 */
export type Clients = {
  list(): ClientRecord[];
  get(id: number): ClientRecord | null;
  create(
    input: ClientInput,
  ):
    | { readonly kind: "created"; readonly id: number }
    | { readonly kind: "name_taken" };
  update(id: number, input: ClientInput): "updated" | "unknown" | "name_taken";
  /** An app belongs to one client at a time. */
  attachApp(clientId: number, app: string): "attached" | "taken" | "unknown";
  detachApp(clientId: number, app: string): boolean;
  clientOfApp(app: string): number | null;
  /** The client's price versions, newest first. */
  prices(clientId: number): ClientPrice[];
  /** False when the client is unknown. */
  setPrice(
    clientId: number,
    price: Pick<ClientPrice, "costMultipleThousandths" | "creditPriceMicroEur">,
  ): boolean;
  /** The rate versions, newest first. */
  exchangeRates(): ExchangeRate[];
  /** A new version, in force from now; set by hand unless told otherwise. */
  setExchangeRate(microEurPerUsd: number, source?: ExchangeRateSource): void;
  /** The rate in force at `at` (ISO), or null before the first one. */
  exchangeRateAt(at: string): number | null;
  /** How a copy of the client is priced at `at` (ISO); null if a version is missing. */
  pricingAt(clientId: number, at: string): DebitPricing | null;
};

type ClientRow = {
  id: number;
  name: string;
  billing_email: string;
  notes: string;
  active: number;
  low_balance_threshold_hundredths: number;
  blocking_threshold_hundredths: number;
  created_at: string;
};

export function createClients(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly now?: () => number;
}): Clients {
  const { db, auditLog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrateBilling(db);
  const isoNow = () => new Date(now()).toISOString();

  const appsOf = db.query<{ app: string }, [number]>(
    "SELECT app FROM client_apps WHERE client_id = ? ORDER BY app",
  );
  const record = (row: ClientRow): ClientRecord => ({
    id: row.id,
    name: row.name,
    billingEmail: row.billing_email,
    notes: row.notes,
    lowBalanceThresholdHundredths: row.low_balance_threshold_hundredths,
    blockingThresholdHundredths: row.blocking_threshold_hundredths,
    active: row.active === 1,
    apps: appsOf.all(row.id).map((r) => r.app),
    createdAt: row.created_at,
  });
  const clientRow = db.query<ClientRow, [number]>(
    "SELECT * FROM clients WHERE id = ?",
  );
  const nameTaken = db.query<{ id: number }, [string]>(
    "SELECT id FROM clients WHERE name = ?",
  );
  const rateAt = db.query<{ micro_eur_per_usd: number }, [string]>(
    `SELECT micro_eur_per_usd FROM exchange_rates WHERE from_at <= ?
     ORDER BY from_at DESC, id DESC LIMIT 1`,
  );
  const priceAt = db.query<
    { cost_multiple_thousandths: number; credit_price_micro_eur: number },
    [number, string]
  >(
    `SELECT cost_multiple_thousandths, credit_price_micro_eur
     FROM client_prices WHERE client_id = ? AND from_at <= ?
     ORDER BY from_at DESC, id DESC LIMIT 1`,
  );

  const create = db.transaction((input: ClientInput) => {
    if (nameTaken.get(input.name) !== null) {
      return { kind: "name_taken" } as const;
    }
    const row = db
      .query<
        { id: number },
        [string, string, string, number, number, number, string]
      >(
        `INSERT INTO clients (name, billing_email, notes, active,
           low_balance_threshold_hundredths, blocking_threshold_hundredths,
           created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        input.name,
        input.billingEmail,
        input.notes,
        input.active ? 1 : 0,
        input.lowBalanceThresholdHundredths,
        input.blockingThresholdHundredths,
        isoNow(),
      );
    if (row === null) throw new Error("the client was not stored");
    auditLog.append("operator", "client.created", {
      clientId: row.id,
      name: input.name,
      blockingThresholdHundredths: input.blockingThresholdHundredths,
    });
    return { kind: "created", id: row.id } as const;
  });

  const update = db.transaction((id: number, input: ClientInput) => {
    if (clientRow.get(id) === null) return "unknown" as const;
    const other = nameTaken.get(input.name);
    if (other !== null && other.id !== id) return "name_taken" as const;
    db.query(
      `UPDATE clients SET name = ?, billing_email = ?, notes = ?, active = ?,
         low_balance_threshold_hundredths = ?,
         blocking_threshold_hundredths = ? WHERE id = ?`,
    ).run(
      input.name,
      input.billingEmail,
      input.notes,
      input.active ? 1 : 0,
      input.lowBalanceThresholdHundredths,
      input.blockingThresholdHundredths,
      id,
    );
    auditLog.append("operator", "client.updated", {
      clientId: id,
      name: input.name,
      active: input.active,
      lowBalanceThresholdHundredths: input.lowBalanceThresholdHundredths,
      blockingThresholdHundredths: input.blockingThresholdHundredths,
    });
    return "updated" as const;
  });

  const attachApp = db.transaction((clientId: number, app: string) => {
    if (clientRow.get(clientId) === null) return "unknown" as const;
    const owner = db
      .query<{ client_id: number }, [string]>(
        "SELECT client_id FROM client_apps WHERE app = ?",
      )
      .get(app);
    if (owner !== null) return "taken" as const;
    db.query(
      "INSERT INTO client_apps (app, client_id, attached_at) VALUES (?, ?, ?)",
    ).run(app, clientId, isoNow());
    auditLog.append("operator", "client.app_attached", { clientId, app });
    return "attached" as const;
  });

  const detachApp = db.transaction((clientId: number, app: string) => {
    const removed = db
      .query("DELETE FROM client_apps WHERE app = ? AND client_id = ?")
      .run(app, clientId).changes;
    if (removed === 1) {
      auditLog.append("operator", "client.app_detached", { clientId, app });
    }
    return removed === 1;
  });

  const setPrice = db.transaction(
    (
      clientId: number,
      price: Pick<
        ClientPrice,
        "costMultipleThousandths" | "creditPriceMicroEur"
      >,
    ) => {
      if (clientRow.get(clientId) === null) return false;
      db.query(
        `INSERT INTO client_prices (client_id, from_at,
           cost_multiple_thousandths, credit_price_micro_eur)
         VALUES (?, ?, ?, ?)`,
      ).run(
        clientId,
        isoNow(),
        price.costMultipleThousandths,
        price.creditPriceMicroEur,
      );
      auditLog.append("operator", "client.price_set", {
        clientId,
        costMultipleThousandths: price.costMultipleThousandths,
        creditPriceMicroEur: price.creditPriceMicroEur,
      });
      return true;
    },
  );

  const setExchangeRate = db.transaction(
    (microEurPerUsd: number, source: ExchangeRateSource) => {
      const rateDate = source.kind === "ecb" ? source.rateDate : null;
      db.query(
        `INSERT INTO exchange_rates (from_at, micro_eur_per_usd, source,
           rate_date) VALUES (?, ?, ?, ?)`,
      ).run(isoNow(), microEurPerUsd, source.kind, rateDate);
      if (source.kind === "manual") {
        auditLog.append("operator", "exchange_rate.set", { microEurPerUsd });
      } else {
        auditLog.append("system", "exchange_rate.set", {
          microEurPerUsd,
          source: "ecb",
          rateDate,
        });
      }
    },
  );

  return {
    list() {
      return db
        .query<ClientRow, []>("SELECT * FROM clients ORDER BY name")
        .all()
        .map(record);
    },
    get(id) {
      const row = clientRow.get(id);
      return row === null ? null : record(row);
    },
    create: (input) => create.immediate(input),
    update: (id, input) => update.immediate(id, input),
    attachApp: (clientId, app) => attachApp.immediate(clientId, app),
    detachApp: (clientId, app) => detachApp.immediate(clientId, app),
    clientOfApp(app) {
      return (
        db
          .query<{ client_id: number }, [string]>(
            "SELECT client_id FROM client_apps WHERE app = ?",
          )
          .get(app)?.client_id ?? null
      );
    },
    prices(clientId) {
      return db
        .query<
          {
            id: number;
            from_at: string;
            cost_multiple_thousandths: number;
            credit_price_micro_eur: number;
          },
          [number]
        >(
          `SELECT * FROM client_prices WHERE client_id = ?
           ORDER BY from_at DESC, id DESC`,
        )
        .all(clientId)
        .map((row) => ({
          id: row.id,
          fromAt: row.from_at,
          costMultipleThousandths: row.cost_multiple_thousandths,
          creditPriceMicroEur: row.credit_price_micro_eur,
        }));
    },
    setPrice: (clientId, price) => setPrice.immediate(clientId, price),
    exchangeRates() {
      return db
        .query<
          {
            id: number;
            from_at: string;
            micro_eur_per_usd: number;
            source: ExchangeRateSource["kind"];
            rate_date: string | null;
          },
          []
        >("SELECT * FROM exchange_rates ORDER BY from_at DESC, id DESC")
        .all()
        .map((row) => ({
          id: row.id,
          fromAt: row.from_at,
          microEurPerUsd: row.micro_eur_per_usd,
          source: row.source,
          rateDate: row.rate_date,
        }));
    },
    setExchangeRate: (microEurPerUsd, source = { kind: "manual" }) =>
      setExchangeRate.immediate(microEurPerUsd, source),
    exchangeRateAt(at) {
      return rateAt.get(at)?.micro_eur_per_usd ?? null;
    },
    pricingAt(clientId, at) {
      const rate = rateAt.get(at);
      const price = priceAt.get(clientId, at);
      if (rate === null || price === null) return null;
      return {
        microEurPerUsd: rate.micro_eur_per_usd,
        costMultipleThousandths: price.cost_multiple_thousandths,
        creditPriceMicroEur: price.credit_price_micro_eur,
      };
    },
  };
}

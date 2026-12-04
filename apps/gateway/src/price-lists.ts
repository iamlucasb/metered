import { Database } from "bun:sqlite";
import { type PriceList, priceListSchema } from "@iamlucasb/metered-protocol";
import { type ActivePricer, createActivePricer } from "./pricing";

/**
 * Every price list the gateway received, from its file at start or from the
 * admin (ADR 0028), and the one active: the latest received. A version is
 * immutable: it never takes other prices.
 */
export type PriceLists = {
  /** Prices each call with the active list. */
  readonly pricer: ActivePricer;
  active(): PriceList;
  /**
   * Activates a list the admin approved: `conflict` when the gateway holds
   * its version with other prices, and then nothing changes.
   */
  activate(list: PriceList): "activated" | "conflict";
  close(): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS price_lists (
  version TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  received_at TEXT NOT NULL,
  activation INTEGER NOT NULL UNIQUE
) STRICT`;

/** The same prices give the same text, whatever the order of the keys. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Opens the price lists in the gateway's SQLite file and records the
 * operator's file: activated when its version is new (a new file and a
 * restart win), left aside when known (a restart never undoes a list from
 * the admin). Throws when the file reuses a known version with other prices.
 */
export function openPriceLists(
  path: string,
  fileList: PriceList,
): { readonly priceLists: PriceLists; readonly file: "activated" | "known" } {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(SCHEMA);

  const contentOf = db.query<{ content: string }, [string]>(
    "SELECT content FROM price_lists WHERE version = ?",
  );
  const latest = db.query<{ content: string }, []>(
    "SELECT content FROM price_lists ORDER BY activation DESC LIMIT 1",
  );
  const nextActivation = db.query<{ next: number }, []>(
    "SELECT COALESCE(MAX(activation), 0) + 1 AS next FROM price_lists",
  );
  const insert = db.query(
    "INSERT INTO price_lists (version, content, received_at, activation) VALUES (?, ?, ?, ?)",
  );
  const reactivate = db.query(
    "UPDATE price_lists SET activation = ? WHERE version = ?",
  );

  const record = db.transaction(
    (list: PriceList, again: boolean): "new" | "known" | "conflict" => {
      const content = canonical(list);
      const known = contentOf.get(list.version);
      if (known !== null && known.content !== content) return "conflict";
      const activation = nextActivation.get()?.next ?? 1;
      if (known === null) {
        insert.run(list.version, content, new Date().toISOString(), activation);
        return "new";
      }
      if (again) reactivate.run(activation, list.version);
      return "known";
    },
  );

  const fromFile = record.immediate(fileList, false);
  if (fromFile === "conflict") {
    db.close();
    throw new Error(
      `Price list (PRICE_LIST_PATH): version ${fileList.version} is already held with other prices; give the file a new version`,
    );
  }
  const stored = latest.get();
  const active =
    stored === null
      ? fileList
      : priceListSchema.parse(JSON.parse(stored.content));
  const pricer = createActivePricer(active);

  return {
    file: fromFile === "new" ? "activated" : "known",
    priceLists: {
      pricer,
      active: () => pricer.priceList,
      activate(list) {
        if (record.immediate(list, true) === "conflict") return "conflict";
        pricer.activate(list);
        return "activated";
      },
      close: () => db.close(),
    },
  };
}

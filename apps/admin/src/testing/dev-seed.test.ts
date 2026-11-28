import { describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { createAuditLog } from "../audit-log";
import { seedDevBilling } from "./dev-seed";

const NOW = Date.UTC(2030, 2, 20, 12, 0, 0);

describe("admin dev seed", () => {
  it("writes two fictitious clients with apps, prices, a rate history and invoices, once", () => {
    const db = openAdminDatabase(":memory:");
    expect(seedDevBilling(db, NOW)).toBe(true);
    expect(seedDevBilling(db, NOW)).toBe(false);
    const names = db
      .query<{ name: string }, []>("SELECT name FROM clients ORDER BY id")
      .all()
      .map((row) => row.name);
    expect(names).toEqual(["Atelier Exemple", "Démo Formation"]);
    const unpaid = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM invoices WHERE paid_on IS NULL",
      )
      .get();
    expect(unpaid?.n).toBe(1);
    expect(createAuditLog(db).verify()).toMatchObject({ ok: true });
    db.close();
  });
});

import type { Database } from "bun:sqlite";
import { createAuditLog } from "../audit-log";
import { createClients } from "../billing/clients";
import { createLedger } from "../billing/ledger";
import { createReminders } from "../billing/reminders";

// Development support: two fictitious clients for a local admin, with their
// apps (those of the gateway's dev seed), prices, a USD → EUR rate history
// and invoice references, dated before the gateway's fictitious reports so
// these get debited at the first sync. Fictitious names, addresses, rates
// and prices only. The audit log records each change, as for the operator's.

const DAY = 24 * 60 * 60 * 1000;

/** Seeds an empty admin file; returns false, writing nothing, if it holds clients. */
export function seedDevBilling(db: Database, now: number): boolean {
  let clock = now - 100 * DAY;
  const at = () => clock;
  const auditLog = createAuditLog(db, at);
  const clients = createClients({ db, auditLog, now: at });
  if (clients.list().length > 0) return false;
  const reminders = createReminders({
    db,
    auditLog,
    clients,
    mailer: null,
    log: () => {},
    now: at,
  });
  const ledger = createLedger({
    db,
    auditLog,
    clients,
    balanceAlerts: reminders,
    now: at,
  });

  clients.setExchangeRate(800_000);
  const atelier = clients.create({
    name: "Atelier Exemple",
    billingEmail: "facturation@atelier.example",
    notes: "Client fictif du jeu de démonstration.",
    lowBalanceThresholdHundredths: 5_000,
    // An overdraft of 5 credits, a fictitious one.
    blockingThresholdHundredths: -500,
    active: true,
  });
  const demo = clients.create({
    name: "Démo Formation",
    billingEmail: "compta@demo-formation.example",
    notes: "",
    lowBalanceThresholdHundredths: 2_000,
    blockingThresholdHundredths: 0,
    active: true,
  });
  if (atelier.kind !== "created" || demo.kind !== "created") return false;
  clients.attachApp(atelier.id, "sample-app-prod");
  clients.attachApp(atelier.id, "sample-app-preprod");
  clients.attachApp(demo.id, "demo-app-prod");
  clients.setPrice(atelier.id, {
    costMultipleThousandths: 2_500,
    creditPriceMicroEur: 500_000,
  });
  clients.setPrice(demo.id, {
    costMultipleThousandths: 4_000,
    creditPriceMicroEur: 2_000_000,
  });

  const day = (back: number) =>
    new Date(now - back * DAY).toISOString().slice(0, 10);
  clock = now - 95 * DAY;
  ledger.recordInvoice(atelier.id, {
    number: "EX-2030-0001",
    issuedOn: day(95),
    amountCents: 20_000,
    creditsHundredths: 40_000,
  });
  ledger.recordInvoice(demo.id, {
    number: "EX-2030-0002",
    issuedOn: day(95),
    amountCents: 4_000,
    creditsHundredths: 2_000,
  });
  clock = now - 80 * DAY;
  ledger.markInvoicePaid(1, day(80));
  ledger.markInvoicePaid(2, day(82));
  clock = now - 40 * DAY;
  clients.setExchangeRate(850_000);
  clock = now - 35 * DAY;
  ledger.recordInvoice(atelier.id, {
    number: "EX-2030-0003",
    issuedOn: day(35),
    amountCents: 15_000,
    creditsHundredths: 30_000,
  });
  clock = now - 20 * DAY;
  ledger.adjust(atelier.id, {
    hundredths: 500,
    note: "Geste commercial (exemple)",
    idempotencyKey: "dev-seed-adjustment-0001",
  });
  return true;
}

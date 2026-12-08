import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { type FakeSmtp, startFakeSmtp } from "../testing/fake-smtp";
import { type Clients, createClients } from "./clients";
import { createLedger, type Ledger } from "./ledger";
import { createSmtpMailer } from "./mailer";
import {
  createReminders,
  type ReminderLogLine,
  type Reminders,
} from "./reminders";

const DAY = 24 * 60 * 60 * 1000;
const ISSUED = Date.UTC(2030, 0, 10, 0, 0, 0);
const COPY_REF = "copy-ref-0000000000000001";

let db: Database;
let smtp: FakeSmtp;
let auditLog: AuditLog;
let clients: Clients;
let ledger: Ledger;
let reminders: Reminders;
let logs: ReminderLogLine[];
let now: number;
/** The operator's switch of invoice reminders. */
let invoiceRemindersOn: boolean;

function setUp(mailer: "smtp" | "none" = "smtp") {
  reminders = createReminders({
    db,
    auditLog,
    clients,
    mailer:
      mailer === "none"
        ? null
        : createSmtpMailer({
            host: "127.0.0.1",
            port: smtp.port,
            security: "none",
            user: null,
            password: null,
            from: "Billing <billing@operator.example>",
            operatorEmail: "operator@operator.example",
          }),
    log: (line) => logs.push(line),
    signature: () => "Exemple Conseil",
    invoiceRemindersOn: () => invoiceRemindersOn,
    now: () => now,
  });
  ledger = createLedger({
    db,
    auditLog,
    clients,
    now: () => now,
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  smtp = startFakeSmtp();
  logs = [];
  now = ISSUED;
  invoiceRemindersOn = true;
  auditLog = createAuditLog(db, () => now);
  clients = createClients({ db, auditLog, now: () => now });
  clients.create({
    name: "Atelier Exemple",
    billingEmail: "billing@client.example",
    notes: "",
    lowBalanceThresholdHundredths: 1_000,
    blockingThresholdHundredths: 0,
    active: true,
  });
  clients.setExchangeRate(800_000);
  clients.setPrice(1, {
    costMultipleThousandths: 2_500,
    creditPriceMicroEur: 500_000,
  });
  clients.attachApp(1, "sample-app-prod");
  setUp();
  ledger.recordInvoice(1, {
    number: "INV-2030-0001",
    issuedOn: "2030-01-10",
    amountCents: 1_200,
    creditsHundredths: 2_400,
  });
});

afterEach(() => {
  smtp.stop();
  db.close();
});

async function at(days: number) {
  now = ISSUED + days * DAY + 9 * 60 * 60 * 1000;
  reminders.schedule();
  return reminders.deliver();
}

describe("invoice reminders", () => {
  it("writes to the billing contact, copy to the operator, 30 days after the invoice date", async () => {
    expect(await at(29)).toEqual({ sent: 0, failed: 0 });
    expect(await at(30)).toEqual({ sent: 1, failed: 0 });
    const [mail] = smtp.received;
    expect(mail?.from).toBe("billing@operator.example");
    expect(mail?.to.sort()).toEqual([
      "billing@client.example",
      "operator@operator.example",
    ]);
    expect(mail?.data).toMatch(/^Cc: operator@operator\.example$/m);
    const text = textOf(mail?.data ?? "");
    expect(text.trimEnd()).toMatch(/Cordialement,\r?\nExemple Conseil$/);
    expect(text).toContain("INV-2030-0001");
    expect(text).toContain("10/01/2030");
    // Amounts are before tax, as recorded.
    expect(text).toContain("d'un montant de 12,00\u00a0€\u00a0HT");
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "system",
      action: "reminder.sent",
      details: { clientId: 1, kind: "invoice_30", invoiceId: 1 },
    });
  });

  it("writes again at 45 and 60 days, once each, then stops", async () => {
    await at(30);
    await at(31);
    await at(45);
    await at(60);
    await at(90);
    expect(smtp.received).toHaveLength(3);
    expect(reminders.list(1).map((r) => r.kind)).toEqual([
      "invoice_60",
      "invoice_45",
      "invoice_30",
    ]);
  });

  it("sends only the latest reminder due after a pause, not the missed ones", async () => {
    await at(50);
    expect(reminders.list(1).map((r) => r.kind)).toEqual(["invoice_45"]);
    await at(52);
    expect(smtp.received).toHaveLength(1);
  });

  it("sends nothing for a paid invoice", async () => {
    ledger.markInvoicePaid(1, "2030-02-01");
    expect(await at(30)).toEqual({ sent: 0, failed: 0 });
    expect(smtp.received).toEqual([]);
  });

  it("sends nothing for an invoice a credit note cancelled", async () => {
    cancel(1_200);
    expect(await at(30)).toEqual({ sent: 0, failed: 0 });
    expect(await at(60)).toEqual({ sent: 0, failed: 0 });
    expect(smtp.received).toEqual([]);
  });

  it("withdraws a reminder queued for an invoice cancelled or paid before it went out", async () => {
    setUp("none");
    await at(30);
    cancel(1_200);
    setUp();
    expect(await at(31)).toEqual({ sent: 0, failed: 0 });
    expect(smtp.received).toEqual([]);
    expect(reminders.list(1)).toMatchObject([
      { kind: "invoice_30", sentAt: null, withdrawn: true },
    ]);
  });

  it("reminds what is left to pay of an invoice cancelled in part", async () => {
    cancel(200);
    await at(30);
    const text = textOf(smtp.received[0]?.data ?? "");
    expect(text).toContain("12,00\u00a0€\u00a0HT");
    expect(text).toContain("reste à régler 10,00\u00a0€\u00a0HT");
  });

  it("sends none while the operator turned them off, withdraws those queued, and sends the latest due once on again", async () => {
    setUp("none");
    await at(30);
    invoiceRemindersOn = false;
    setUp();
    expect(await at(31)).toEqual({ sent: 0, failed: 0 });
    expect(await at(46)).toEqual({ sent: 0, failed: 0 });
    expect(smtp.received).toEqual([]);
    expect(reminders.list(1)).toMatchObject([
      { kind: "invoice_30", sentAt: null, withdrawn: true },
    ]);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "system",
      action: "reminder.withdrawn",
      details: { clientId: 1, kind: "invoice_30", invoiceId: 1 },
    });
    invoiceRemindersOn = true;
    expect(await at(50)).toEqual({ sent: 1, failed: 0 });
    expect(reminders.list(1).map((r) => r.kind)).toEqual([
      "invoice_45",
      "invoice_30",
    ]);
  });

  it("keeps the balance alerts while invoice reminders are off", async () => {
    invoiceRemindersOn = false;
    reminders.checkBalances(held(2_000));
    expect(reminders.checkBalances(held(500))).toBe(1);
    expect(await reminders.deliver()).toEqual({ sent: 1, failed: 0 });
  });
});

function cancel(amountCents: number) {
  expect(
    ledger.recordCreditNote(1, {
      number: `CN-2030-${amountCents}`,
      issuedOn: "2030-01-12",
      amountCents,
      // Fewer credits than the invoice granted: the balance stays above its threshold.
      creditsHundredths: amountCents,
      note: "Invoice recorded by mistake",
      invoiceId: 1,
    }),
  ).toEqual({ kind: "recorded" });
}

/** Client 1's balance as the gateway holds it, its blocking threshold at 0. */
function held(balanceHundredths: number, blockingThresholdHundredths = 0) {
  return [{ clientId: 1, balanceHundredths, blockingThresholdHundredths }];
}

describe("balance alerts", () => {
  it("warns the client and the operator once when the balance falls under the low-balance threshold", async () => {
    expect(reminders.checkBalances(held(2_400))).toBe(0);
    expect(reminders.checkBalances(held(900))).toBe(1);
    expect(reminders.checkBalances(held(800))).toBe(0);
    expect(await reminders.deliver()).toEqual({ sent: 1, failed: 0 });
    const [mail] = smtp.received;
    expect(subjectOf(mail?.data ?? "")).toBe(
      "Solde de crédits bas : Atelier Exemple",
    );
    expect(mail?.to.sort()).toEqual([
      "billing@client.example",
      "operator@operator.example",
    ]);
    const text = textOf(mail?.data ?? "");
    expect(text).toContain(
      "Le solde de crédits de Atelier Exemple est de 9,00 crédits, sous le seuil d'alerte de 10,00 crédits.",
    );
    expect(text).toContain(
      "Une fois le solde épuisé, les appels de ses applications seront refusés jusqu'à ce que des crédits soient ajoutés.",
    );
  });

  it("says calls are refused once the balance is strictly under the blocking threshold, then accepted again", async () => {
    reminders.checkBalances(held(900));
    expect(reminders.checkBalances(held(0))).toBe(0);
    expect(reminders.checkBalances(held(-100))).toBe(1);
    expect(reminders.checkBalances(held(-300))).toBe(0);
    expect(reminders.checkBalances(held(2_400))).toBe(1);
    expect(await reminders.deliver()).toEqual({ sent: 2, failed: 0 });
    expect(smtp.received.map((mail) => subjectOf(mail.data))).toEqual([
      "Seuil de crédits atteint : Atelier Exemple",
      "Crédits rétablis : Atelier Exemple",
    ]);
    const reached = textOf(smtp.received[0]?.data ?? "");
    // Never a negative balance in a mail: what is over is named so.
    expect(reached).toContain(
      "Le solde de crédits de Atelier Exemple est épuisé, avec un dépassement de 1,00 crédit.",
    );
    expect(reached).toContain(
      "Les appels de ses applications sont refusés jusqu'à ce que des crédits soient ajoutés.",
    );
    expect(reached).not.toMatch(/-\s?\d/);
    const restored = textOf(smtp.received[1]?.data ?? "");
    expect(restored).toContain(
      "Le solde de crédits de Atelier Exemple est de 24,00 crédits : les appels de ses applications sont de nouveau acceptés.",
    );
    expect(restored).not.toContain("seuil d'alerte");
    for (const mail of smtp.received) {
      expect(mail.to.sort()).toEqual([
        "billing@client.example",
        "operator@operator.example",
      ]);
    }
    expect(reminders.list(1).map((r) => r.kind)).toEqual([
      "credits_restored",
      "threshold_reached",
    ]);
  });

  it("names an overdraft by its overrun, and says when restored credits are still low", async () => {
    const client = clients.get(1);
    if (client === null) throw new Error("no client");
    clients.update(1, { ...client, blockingThresholdHundredths: -500 });
    reminders.checkBalances(held(2_400, -500));
    reminders.checkBalances(held(-200, -500));
    reminders.checkBalances(held(-600, -500));
    reminders.checkBalances(held(400, -500));
    await reminders.deliver();
    const [low, reached, restored] = smtp.received.map((mail) =>
      textOf(mail.data),
    );
    expect(low).toContain(
      "Le solde de crédits de Atelier Exemple est épuisé, avec un dépassement de 2,00 crédits, sous le seuil d'alerte de 10,00 crédits.",
    );
    expect(low).toContain(
      "Au-delà d'un dépassement de 5,00 crédits, les appels de ses applications seront refusés",
    );
    expect(reached).toContain(
      "est épuisé, avec un dépassement de 6,00 crédits, au-delà du dépassement autorisé de 5,00 crédits.",
    );
    expect(restored).toContain("est de 4,00 crédits : les appels");
    expect(restored).toContain(
      "Il reste sous le seuil d'alerte de 10,00 crédits.",
    );
    for (const text of [low, reached, restored]) {
      expect(text).not.toMatch(/-\s?\d/);
    }
  });

  it("sends each alert once per crossing, re-armed once the balance is back above", () => {
    reminders.checkBalances(held(2_400));
    reminders.checkBalances(held(900)); // low
    reminders.checkBalances(held(1_000)); // clear again: re-armed
    reminders.checkBalances(held(500)); // low
    reminders.checkBalances(held(-1)); // blocked
    reminders.checkBalances(held(500)); // restored, still low: no low alert
    reminders.checkBalances(held(2_400)); // clear
    reminders.checkBalances(held(-1)); // blocked straight from clear
    expect(
      reminders
        .list(1)
        .map((r) => r.kind)
        .reverse(),
    ).toEqual([
      "low_balance",
      "low_balance",
      "threshold_reached",
      "credits_restored",
      "threshold_reached",
    ]);
  });

  it("records a client's first level without a mail", () => {
    expect(reminders.checkBalances(held(-100))).toBe(0);
    expect(reminders.list(1)).toEqual([]);
    expect(reminders.checkBalances(held(100))).toBe(1);
    expect(reminders.list(1)[0]?.kind).toBe("credits_restored");
  });

  it("counts a blocking threshold the operator raised like a movement, and mails the thresholds it crossed", async () => {
    reminders.checkBalances(held(500, 0));
    const client = clients.get(1);
    if (client === null) throw new Error("no client");
    clients.update(1, { ...client, blockingThresholdHundredths: 600 });
    expect(reminders.checkBalances(held(500, 600))).toBe(1);
    expect(reminders.list(1)[0]?.kind).toBe("threshold_reached");
    // Changed again before the mail goes: it still says what was crossed.
    clients.update(1, {
      ...client,
      lowBalanceThresholdHundredths: 200,
      blockingThresholdHundredths: 100,
    });
    await reminders.deliver();
    expect(textOf(smtp.received[0]?.data ?? "")).toContain(
      "est de 5,00 crédits, sous le seuil de blocage de 6,00 crédits.",
    );
  });

  it("puts no copy data in an alert, only the client's name, balance and thresholds", async () => {
    ledger.recordReports([
      {
        id: 1,
        app: "sample-app-prod",
        copyRef: COPY_REF,
        attemptRef: "attempt-ref-000000002",
        finishedAt: new Date(now).toISOString(),
        reportedAt: new Date(now).toISOString(),
        costMicroUsd: 1_250_000,
        calls: 1,
        callsWithUnknownCost: 0,
      },
    ]);
    ledger.debitPendingReports();
    reminders.checkBalances(held(2_400));
    reminders.checkBalances(held(900));
    reminders.checkBalances(held(-1));
    reminders.checkBalances(held(900));
    await reminders.deliver();
    expect(smtp.received).toHaveLength(3);
    for (const mail of smtp.received) {
      for (const part of [mail.data, textOf(mail.data)]) {
        expect(part).not.toContain("copy-ref");
        expect(part).not.toContain("attempt-ref");
        expect(part).not.toContain("sample-app");
      }
    }
  });
});

describe("delivery", () => {
  it("keeps a reminder the server refused, logs why without content, and sends it next time", async () => {
    smtp.refuse = true;
    expect(await at(30)).toEqual({ sent: 0, failed: 1 });
    expect(logs).toEqual([
      {
        level: "error",
        msg: "mail not sent",
        reminderId: 1,
        kind: "invoice_30",
        reason: "554",
      },
    ]);
    expect(reminders.list(1)[0]).toMatchObject({ sentAt: null, attempts: 1 });
    smtp.refuse = false;
    expect(await at(31)).toEqual({ sent: 1, failed: 0 });
    expect(smtp.received).toHaveLength(1);
  });

  it("keeps the reminders while no SMTP server is configured", async () => {
    setUp("none");
    expect(await at(30)).toEqual({ sent: 0, failed: 0 });
    expect(reminders.list(1)).toMatchObject([
      { kind: "invoice_30", sentAt: null },
    ]);
  });

  it("describes its mail server in French, never a password", async () => {
    expect(reminders.mailerSettings()?.description).toBe(
      `127.0.0.1:${smtp.port}, sans chiffrement, expéditeur Billing <billing@operator.example>`,
    );
  });

  it("sends a test mail to the operator", async () => {
    expect(await reminders.sendTestMail()).toBe("sent");
    expect(smtp.received[0]?.to).toEqual(["operator@operator.example"]);
    expect(auditLog.entries()[0]).toMatchObject({
      actor: "operator",
      action: "mail.test_sent",
    });
    setUp("none");
    expect(await reminders.sendTestMail()).toBe("not_configured");
  });
});

/** The decoded subject of a raw message. */
function subjectOf(data: string): string {
  const header = /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(data)?.[1] ?? "";
  return header
    .split(/\r\n[ \t]/)
    .map((part) =>
      part.replace(/=\?utf-8\?([BQ])\?([^?]*)\?=/gi, (_all, kind, text) =>
        kind.toUpperCase() === "B"
          ? Buffer.from(text, "base64").toString("utf8")
          : Buffer.from(
              text
                .replace(/_/g, " ")
                .replace(/=([0-9A-F]{2})/gi, (_m: string, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                ),
              "latin1",
            ).toString("utf8"),
      ),
    )
    .join("")
    .replace(/\?=\s*=\?/g, "");
}

/** The body of a raw message, decoded from quoted-printable or base64. */
function textOf(data: string): string {
  const split = data.indexOf("\r\n\r\n");
  const headers = data.slice(0, split);
  const body = data.slice(split + 4);
  const encoding =
    /^Content-Transfer-Encoding: (.*)$/im.exec(headers)?.[1]?.trim() ?? "";
  if (/^base64$/i.test(encoding)) {
    return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (/^quoted-printable$/i.test(encoding)) {
    const bytes = body
      .replace(/=\r\n/g, "")
      .replace(/=([0-9A-F]{2})/gi, (_m, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    return Buffer.from(bytes, "latin1").toString("utf8");
  }
  return body;
}

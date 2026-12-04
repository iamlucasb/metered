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
    now: () => now,
  });
  ledger = createLedger({
    db,
    auditLog,
    clients,
    balanceAlerts: reminders,
    now: () => now,
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  smtp = startFakeSmtp();
  logs = [];
  now = ISSUED;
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
    expect(text).toContain("12,00\u00a0€");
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
    expect(text).toContain("12,00\u00a0€");
    expect(text).toContain("reste à régler 10,00\u00a0€");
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

describe("balance alerts", () => {
  it("mails the client and the operator when the balance falls under its threshold, then at zero", async () => {
    const debit = (id: number) => {
      ledger.recordReports([
        {
          id,
          app: "sample-app-prod",
          copyRef: `${COPY_REF.slice(0, -1)}${id}`,
          attemptRef: "attempt-ref-000000002",
          finishedAt: new Date(now).toISOString(),
          reportedAt: new Date(now).toISOString(),
          costMicroUsd: 1_250_000,
          calls: 1,
          callsWithUnknownCost: 0,
        },
      ]);
      ledger.debitPendingReports();
    };
    debit(1); // 24 → 19 credits
    debit(2); // 19 → 14
    debit(3); // 14 → 9: under 10
    await reminders.deliver();
    debit(4); // 9 → 4
    debit(5); // 4 → −1
    await reminders.deliver();
    expect(smtp.received.map((mail) => subjectOf(mail.data))).toEqual([
      "Solde de crédits bas : Atelier Exemple",
      "Solde de crédits épuisé : Atelier Exemple",
    ]);
    expect(textOf(smtp.received[0]?.data ?? "")).toContain("9,00 crédits");
    // Below zero, the mail says how much is over, never a negative balance.
    const spent = textOf(smtp.received[1]?.data ?? "");
    expect(spent).toContain("est épuisé");
    expect(spent).toContain(
      "un dépassement de 1,00 crédit, déduit de la prochaine recharge",
    );
    expect(spent).not.toMatch(/-\s?\d/);
    for (const mail of smtp.received) {
      expect(mail.to.sort()).toEqual([
        "billing@client.example",
        "operator@operator.example",
      ]);
      // No copy data in a mail: no ref, no app.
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

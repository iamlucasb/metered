import type { Database } from "bun:sqlite";
import type { GatewayAlerts } from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "./admin-database";
import { createSmtpMailer } from "./billing/mailer";
import {
  createOperatorMails,
  type OperatorMailLogLine,
  type OperatorMails,
} from "./operator-mails";
import {
  type FakeSmtp,
  startFakeSmtp,
  subjectOf,
  textOf,
} from "./testing/fake-smtp";

const MINUTE = 60_000;
const START = Date.UTC(2030, 0, 15, 8, 0, 0);

let db: Database;
let smtp: FakeSmtp;
let mails: OperatorMails;
let logs: OperatorMailLogLine[];
let now: number;

function setUp(mailer: "smtp" | "none" = "smtp") {
  mails = createOperatorMails({
    db,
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
    now: () => now,
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  smtp = startFakeSmtp();
  logs = [];
  now = START;
  setUp();
});

afterEach(() => {
  smtp.stop();
  db.close();
});

/** The subjects and texts of the mails received so far. */
function received() {
  return smtp.received.map((mail) => ({
    to: mail.to,
    subject: subjectOf(mail.data),
    text: textOf(mail.data),
  }));
}

describe("security mails", () => {
  it("mails the operator at once on a sign-in, with its time and passkey", async () => {
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    const [mail] = received();
    expect(mail?.to).toEqual(["operator@operator.example"]);
    expect(mail?.subject).toBe("metered : connexion à l'admin");
    expect(mail?.text).toContain("15/01/2030 09:00, passkey « Laptop »");
    expect(mail?.text).toContain("« Sécurité »");
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
  });

  it("mails a passkey added and a recovery code used, each of its own kind", async () => {
    mails.queueSecurityMail({ kind: "passkey_added", passkeyName: "Phone" });
    mails.queueSecurityMail({ kind: "recovery_code_used", codesLeft: 9 });
    expect(await mails.deliver()).toEqual({ sent: 2, failed: 0 });
    const [added, recovery] = received();
    expect(added?.subject).toBe("metered : passkey ajoutée");
    expect(added?.text).toContain("15/01/2030 09:00, passkey « Phone »");
    expect(recovery?.subject).toBe("metered : code de secours utilisé");
    expect(recovery?.text).toContain("15/01/2030 09:00, 9 codes restants");
  });

  it("sends the first of a burst at once, and the next ones together once 15 minutes have passed", async () => {
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    await mails.deliver();
    now += 2 * MINUTE;
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    now += 3 * MINUTE;
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Phone" });
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    now = START + 15 * MINUTE;
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    const second = received()[1];
    expect(second?.subject).toBe("metered : 2 connexions à l'admin");
    expect(second?.text).toContain("15/01/2030 09:02, passkey « Laptop »");
    expect(second?.text).toContain("15/01/2030 09:05, passkey « Phone »");
    // A quiet period later, the next one goes at once again.
    now += 60 * MINUTE;
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
  });

  it("holds a sign-in that comes while the previous mail goes out for the next period", async () => {
    smtp.onMail = () => {
      mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Phone" });
    };
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    delete smtp.onMail;
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    now += 15 * MINUTE;
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[1]?.text).toContain("passkey « Phone »");
  });

  it("keeps a mail the SMTP server refused, logs its code, and sends it at the next delivery", async () => {
    smtp.refuse = true;
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 1 });
    expect(logs).toEqual([
      {
        level: "error",
        msg: "mail not sent",
        operatorMailId: 1,
        kind: "sign_in",
        reason: "554",
      },
    ]);
    smtp.refuse = false;
    now += MINUTE;
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Phone" });
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[0]?.subject).toBe("metered : 2 connexions à l'admin");
  });

  it("sends again, once restarted, a mail the admin stopped while sending it", async () => {
    const stalled = createOperatorMails({
      db,
      mailer: {
        operatorEmail: "operator@operator.example",
        description: "a server that never answers",
        send: () => new Promise<void>(() => {}),
      },
      log: (line) => logs.push(line),
      now: () => now,
    });
    stalled.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    void stalled.deliver();
    await Bun.sleep(1);
    // The admin stops while the mail goes out, and starts again.
    setUp();
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[0]?.text).toContain("passkey « Laptop »");
  });

  it("queues nothing without an SMTP server: no stale mail once one is set", async () => {
    setUp("none");
    mails.queueSecurityMail({ kind: "sign_in", passkeyName: "Laptop" });
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    setUp();
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    expect(smtp.received).toEqual([]);
  });
});

/** The gateway's alerts under one run, counts so far. */
function alerts(
  counts: GatewayAlerts["counts"],
  runId = "gateway-run-000000001",
): GatewayAlerts {
  return { runId, startedAt: "2030-01-15T07:00:00.000Z", counts };
}

describe("gateway alerts", () => {
  it("mails each kind of alert once, with its counts, codes and models", async () => {
    mails.recordGatewayAlerts(
      alerts([
        {
          kind: "safety_cap_reached",
          app: "sample-app-prod",
          keyId: 3,
          window: "24h",
          count: 4,
        },
        {
          kind: "usage_unknown",
          provider: "openai",
          operation: "responses",
          model: "example-openai-text-model",
          outcome: "aborted",
          count: 2,
        },
        {
          kind: "price_missing",
          provider: "mistral",
          model: "example-unpriced-model",
          count: 1,
        },
        {
          kind: "calls_interrupted",
          oldestStartedAt: "2030-01-15T06:58:00.000Z",
          count: 3,
        },
      ]),
    );
    expect(await mails.deliver()).toEqual({ sent: 4, failed: 0 });
    const bySubject = Object.fromEntries(
      received().map((mail) => [mail.subject, mail.text]),
    );
    expect(Object.keys(bySubject).sort()).toEqual([
      "metered : appels interrompus",
      "metered : appels sans prix",
      "metered : appels à usage inconnu",
      "metered : plafond de sécurité atteint",
    ]);
    expect(bySubject["metered : plafond de sécurité atteint"]).toContain(
      "- sample-app-prod (clé n° 3), plafond sur 24 h : 4 appels refusés",
    );
    expect(bySubject["metered : appels à usage inconnu"]).toContain(
      "- OpenAI responses, example-openai-text-model, aborted : 2 appels",
    );
    expect(bySubject["metered : appels sans prix"]).toContain(
      "- Mistral example-unpriced-model : 1 appel",
    );
    expect(bySubject["metered : appels interrompus"]).toContain(
      "- 3 appels, le plus ancien commencé le 15/01/2030 07:58",
    );
  });

  it("mails only what the gateway counted since the last read, and its counts again after a restart", async () => {
    const priceMissing = (count: number) => ({
      kind: "price_missing" as const,
      provider: "openai" as const,
      model: "example-unpriced-model",
      count,
    });
    mails.recordGatewayAlerts(alerts([priceMissing(2)]));
    await mails.deliver();
    mails.recordGatewayAlerts(alerts([priceMissing(2)]));
    now += 61 * MINUTE;
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    mails.recordGatewayAlerts(alerts([priceMissing(5)]));
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[1]?.text).toContain(
      "- OpenAI example-unpriced-model : 3 appels",
    );
    now += 61 * MINUTE;
    mails.recordGatewayAlerts(
      alerts([priceMissing(1)], "gateway-run-000000002"),
    );
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[2]?.text).toContain(
      "- OpenAI example-unpriced-model : 1 appel",
    );
  });

  it("holds the alerts of the hour after a mail of the same kind, then sends them summed in one", async () => {
    const cap = (count: number) => ({
      kind: "safety_cap_reached" as const,
      app: "sample-app-prod",
      keyId: 3,
      window: "30d" as const,
      count,
    });
    mails.recordGatewayAlerts(alerts([cap(1)]));
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    for (const count of [10, 40, 90]) {
      now += 10 * MINUTE;
      mails.recordGatewayAlerts(alerts([cap(count)]));
      expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    }
    now = START + 60 * MINUTE;
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[1]?.text).toContain(
      "- sample-app-prod (clé n° 3), plafond sur 30 jours : 89 appels refusés",
    );
  });

  it("mails refusals in bulk: more than 50 calls refused within 5 minutes, per metered error type", async () => {
    const refused = (invalidKey: number, blocked: number) =>
      alerts([
        { kind: "call_refused", reason: "invalid_app_key", count: invalidKey },
        { kind: "call_refused", reason: "credits_exhausted", count: blocked },
      ]);
    // 50 in 10 minutes: never more than 50 within 5.
    mails.recordGatewayAlerts(refused(20, 5));
    now += 6 * MINUTE;
    mails.recordGatewayAlerts(refused(40, 10));
    expect(await mails.deliver()).toEqual({ sent: 0, failed: 0 });
    // 26 more within 5 minutes of the 25 before: 51.
    now += 4 * MINUTE;
    mails.recordGatewayAlerts(refused(60, 16));
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    const [mail] = received();
    expect(mail?.subject).toBe("metered : appels refusés en nombre");
    expect(mail?.text).toContain("- invalid_app_key : 40 appels");
    expect(mail?.text).toContain("- credits_exhausted : 11 appels");
  });

  it("never mails a refusal counted in an earlier mail again", async () => {
    const refused = (count: number) =>
      alerts([{ kind: "call_refused", reason: "invalid_app_key", count }]);
    mails.recordGatewayAlerts(refused(60));
    await mails.deliver();
    now += MINUTE;
    mails.recordGatewayAlerts(refused(70));
    now += 61 * MINUTE;
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[1]?.text).toContain("- invalid_app_key : 10 appels");
  });

  it("keeps reading the gateway without an SMTP server, so setting one later mails nothing old", async () => {
    setUp("none");
    const missing = (count: number) =>
      alerts([
        { kind: "price_missing", provider: "openai", model: null, count },
      ]);
    mails.recordGatewayAlerts(missing(3));
    setUp();
    mails.recordGatewayAlerts(missing(4));
    expect(await mails.deliver()).toEqual({ sent: 1, failed: 0 });
    expect(received()[0]?.text).toContain(
      "- OpenAI, modèle non nommé : 1 appel",
    );
  });
});

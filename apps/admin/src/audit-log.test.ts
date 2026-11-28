import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "./admin-database";
import { type AuditLog, createAuditLog } from "./audit-log";

let db: Database;
let log: AuditLog;
let now: number;

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = Date.UTC(2030, 0, 15, 12, 0, 0);
  log = createAuditLog(db, () => now);
});

afterEach(() => db.close());

describe("audit log", () => {
  it("keeps each entry with its time, actor, action and details", () => {
    log.append("operator", "app_key.created", { keyId: 3, app: "sample-app" });
    expect(log.entries()).toEqual([
      {
        seq: 1,
        at: "2030-01-15T12:00:00.000Z",
        actor: "operator",
        action: "app_key.created",
        details: { app: "sample-app", keyId: 3 },
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
  });

  it("lists the newest entries first, a page at a time", () => {
    for (let i = 1; i <= 5; i += 1) {
      log.append("operator", "sign_in.succeeded", { n: i });
    }
    expect(log.entries({ limit: 2 }).map((entry) => entry.seq)).toEqual([5, 4]);
    expect(
      log.entries({ limit: 2, before: 4 }).map((entry) => entry.seq),
    ).toEqual([3, 2]);
  });

  it("verifies an untouched chain", () => {
    log.append("console", "setup.token_issued", {});
    log.append("operator", "setup.completed", { passkeyId: 1 });
    expect(log.verify()).toEqual({ ok: true, entries: 2 });
  });

  it("refuses to change or delete an entry", () => {
    log.append("operator", "sign_in.succeeded", {});
    expect(() => db.run("UPDATE audit_log SET actor = 'someone'")).toThrow(
      "append-only",
    );
    expect(() => db.run("DELETE FROM audit_log")).toThrow("append-only");
  });

  it("finds the first entry changed behind its back", () => {
    log.append("operator", "app_key.created", { keyId: 1, app: "a" });
    log.append("operator", "app_key.created", { keyId: 2, app: "b" });
    log.append("operator", "app_key.revoked", { keyId: 1 });
    // Someone with write access to the file drops the guard and edits.
    db.run("DROP TRIGGER audit_log_append_only_update");
    db.run(
      `UPDATE audit_log SET details = '{"app":"c","keyId":2}' WHERE seq = 2`,
    );
    expect(log.verify()).toEqual({ ok: false, entries: 3, brokenAt: 2 });
  });

  it("finds an entry deleted behind its back", () => {
    log.append("operator", "app_key.created", { keyId: 1, app: "a" });
    log.append("operator", "app_key.revoked", { keyId: 1 });
    log.append("operator", "sign_out", {});
    db.run("DROP TRIGGER audit_log_append_only_delete");
    db.run("DELETE FROM audit_log WHERE seq = 2");
    expect(log.verify()).toEqual({ ok: false, entries: 2, brokenAt: 3 });
  });

  it("chains each entry to the one before", () => {
    log.append("operator", "sign_in.succeeded", {});
    log.append("operator", "sign_out", {});
    const [second, first] = log.entries();
    expect(second?.hash).not.toBe(first?.hash);
    expect(log.head()).toEqual({ seq: 2, hash: second?.hash });
  });
});

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { type Clients, createClients } from "./clients";
import { createEcbSource, type EcbSource } from "./ecb";
import {
  createExchangeRateFeed,
  type ExchangeRateFeed,
  type ExchangeRateFeedLogLine,
} from "./exchange-rate-feed";

// The daily ECB rate and the operator's own (ADR 0036), with the ECB's file
// as recorded (test/fixtures/ecb): no test reaches the network.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 5, 6, 0, 0);

const RECORDED = readFileSync(
  new URL("../../test/fixtures/ecb/eurofxref-daily.xml", import.meta.url),
  "utf8",
);
/** The recorded file, at another day and dollar rate. */
const fileAt = (day: string, usdPerEur: string) =>
  RECORDED.replace("2026-12-04", day).replace(
    "rate='1.0801'",
    `rate='${usdPerEur}'`,
  );

let db: Database;
let auditLog: AuditLog;
let clients: Clients;
let now: number;
let answer: (request: Request) => Response | Promise<Response>;
let requests: number;
let logs: ExchangeRateFeedLogLine[];

function ecb(): EcbSource {
  return createEcbSource({
    fetch: async (request) => {
      requests += 1;
      return answer(request);
    },
    now: () => now,
    timeoutMs: 20,
  });
}

function feedWith(
  options: { maxChangePercent?: number; staleAfterDays?: number } = {},
): ExchangeRateFeed {
  return createExchangeRateFeed({
    db,
    clients,
    auditLog,
    source: ecb(),
    maxChangePercent: options.maxChangePercent ?? 10,
    staleAfterDays: options.staleAfterDays ?? 3,
    now: () => now,
    log: (line) => logs.push(line),
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = START;
  auditLog = createAuditLog(db, () => now);
  clients = createClients({ db, auditLog, now: () => now });
  answer = () => new Response(RECORDED);
  requests = 0;
  logs = [];
});

afterEach(() => db.close());

describe("exchange rate feed: the daily ECB rate", () => {
  it("gives a new instance a rate at its first run, from the ECB, without any input", async () => {
    const feed = feedWith();
    expect(feed.status().mode).toBe("auto");
    const check = await feed.updateIfDue();
    expect(check).toMatchObject({
      outcome: "updated",
      rateDate: "2026-12-04",
      microEurPerUsd: 925_840,
    });
    expect(clients.exchangeRates()).toEqual([
      {
        id: 1,
        fromAt: "2026-12-05T06:00:00.000Z",
        microEurPerUsd: 925_840,
        source: "ecb",
        rateDate: "2026-12-04",
      },
    ]);
    expect(feed.status().lastCheck).toEqual(check);
    expect(logs).toEqual([
      {
        level: "info",
        msg: "exchange rate updated",
        rateDate: "2026-12-04",
        microEurPerUsd: 925_840,
      },
    ]);
  });

  it("reads the ECB once a day, and makes a version only when the rate differs", async () => {
    const feed = feedWith();
    await feed.updateIfDue();
    now += 23 * HOUR;
    expect(await feed.updateIfDue()).toBeNull();
    expect(requests).toBe(1);
    // The same rate the next day (a weekend): checked, no new version.
    now += HOUR;
    expect(await feed.updateIfDue()).toMatchObject({ outcome: "unchanged" });
    expect(clients.exchangeRates()).toHaveLength(1);
    now += DAY;
    answer = () => new Response(fileAt("2026-12-07", "1.0850"));
    expect(await feed.updateIfDue()).toMatchObject({
      outcome: "updated",
      rateDate: "2026-12-07",
      microEurPerUsd: 921_659, // 1 000 000 / 1.085 = 921 658.98…
    });
    expect(clients.exchangeRates().map((rate) => rate.microEurPerUsd)).toEqual([
      921_659, 925_840,
    ]);
    expect(requests).toBe(3);
  });

  it("reads once when asked twice at the same time, and records one version", async () => {
    const feed = feedWith();
    const [first, second] = await Promise.all([
      feed.updateIfDue(),
      feed.updateIfDue(),
    ]);
    expect(first).toMatchObject({ outcome: "updated" });
    expect(second).toEqual(first);
    expect(requests).toBe(1);
    expect(clients.exchangeRates()).toHaveLength(1);
  });

  it("keeps the last rate when the file is invalid, and tries again at the next run", async () => {
    const feed = feedWith();
    await feed.updateIfDue();
    now += DAY;
    answer = () => new Response("<html>Maintenance</html>");
    expect(await feed.updateIfDue()).toMatchObject({
      outcome: "failed",
      reason: "unexpected file",
    });
    expect(clients.exchangeRateAt(new Date(now).toISOString())).toBe(925_840);
    expect(logs.at(-1)).toEqual({
      level: "error",
      msg: "exchange rate check failed",
      reason: "unexpected file",
    });
    now += HOUR;
    answer = () => new Response(RECORDED);
    expect(await feed.updateIfDue()).toMatchObject({ outcome: "unchanged" });
  });

  it("keeps the last rate when the ECB does not answer in time", async () => {
    const feed = feedWith();
    await feed.updateIfDue();
    now += DAY;
    // A fetch that never answers but to its timeout's abort.
    answer = (request) =>
      new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () =>
          reject(request.signal.reason),
        );
      });
    expect(await feed.updateIfDue()).toMatchObject({
      outcome: "failed",
      reason: "TimeoutError",
    });
    expect(clients.exchangeRates()).toHaveLength(1);
  });

  it("refuses a rate that moves more than the configured share from the one in force, and logs it", async () => {
    const feed = feedWith({ maxChangePercent: 5 });
    await feed.updateIfDue();
    now += DAY;
    // 1 000 000 / 1.2 = 833 333: 10 % under 925 840.
    answer = () => new Response(fileAt("2026-12-07", "1.2"));
    expect(await feed.updateIfDue()).toMatchObject({
      outcome: "implausible",
      rateDate: "2026-12-07",
      microEurPerUsd: 833_333,
    });
    expect(clients.exchangeRates()).toHaveLength(1);
    expect(logs.at(-1)).toEqual({
      level: "error",
      msg: "exchange rate refused",
      rateDate: "2026-12-07",
      microEurPerUsd: 833_333,
      inForceMicroEurPerUsd: 925_840,
      maxChangePercent: 5,
    });
    // Not read again before a day: the file would say the same.
    now += HOUR;
    expect(await feed.updateIfDue()).toBeNull();
    // A move within the share is taken.
    now += DAY;
    answer = () => new Response(fileAt("2026-12-08", "1.1"));
    expect(await feed.updateIfDue()).toMatchObject({ outcome: "updated" });
  });

  it("is stale after the configured days without an accepted read, and no longer once one is", async () => {
    const feed = feedWith({ staleAfterDays: 3 });
    await feed.updateIfDue();
    answer = () => new Response("", { status: 503 });
    for (let hours = 1; hours < 72; hours += 1) {
      now = START + hours * HOUR;
      await feed.updateIfDue();
    }
    expect(feed.status().stale).toBeNull();
    now = START + 3 * DAY;
    await feed.updateIfDue();
    expect(feed.status().stale).toEqual({
      since: "2026-12-05T06:00:00.000Z",
      days: 3,
    });
    expect(feed.status().lastCheck).toMatchObject({
      outcome: "failed",
      reason: "status 503",
    });
    answer = () => new Response(RECORDED);
    now += HOUR;
    await feed.updateIfDue();
    expect(feed.status().stale).toBeNull();
  });

  it("counts the days without a rate from the start of the automatic mode", async () => {
    answer = () => new Response("", { status: 503 });
    const feed = feedWith({ staleAfterDays: 2 });
    await feed.updateIfDue();
    now += 2 * DAY;
    await feed.updateIfDue();
    expect(feed.status().stale).toEqual({
      since: "2026-12-05T06:00:00.000Z",
      days: 2,
    });
  });
});

describe("exchange rate feed: the operator's own rate", () => {
  it("sets a rate by hand, switches to the manual mode, and stops the daily update", async () => {
    const feed = feedWith();
    await feed.updateIfDue();
    now += HOUR;
    feed.setByHand(900_000);
    expect(feed.status()).toMatchObject({
      mode: "manual",
      modeSince: "2026-12-05T07:00:00.000Z",
      stale: null,
    });
    expect(clients.exchangeRates()[0]).toMatchObject({
      microEurPerUsd: 900_000,
      source: "manual",
      rateDate: null,
    });
    now += 10 * DAY;
    expect(await feed.updateIfDue()).toBeNull();
    expect(requests).toBe(1);
    expect(feed.status().stale).toBeNull();
    expect(clients.exchangeRateAt(new Date(now).toISOString())).toBe(900_000);
    expect(
      auditLog
        .entries()
        .map((entry) => [entry.actor, entry.action, entry.details]),
    ).toEqual([
      ["operator", "exchange_rate.set", { microEurPerUsd: 900_000 }],
      ["operator", "exchange_rate.mode_set", { mode: "manual" }],
      [
        "system",
        "exchange_rate.set",
        { microEurPerUsd: 925_840, rateDate: "2026-12-04" },
      ],
    ]);
  });

  it("reads the ECB at once when switched back to automatic", async () => {
    const feed = feedWith();
    await feed.updateIfDue();
    now += HOUR;
    feed.setByHand(900_000);
    now += HOUR;
    feed.setMode("auto");
    expect(feed.status()).toMatchObject({
      mode: "auto",
      modeSince: "2026-12-05T08:00:00.000Z",
    });
    expect(await feed.updateIfDue()).toMatchObject({ outcome: "updated" });
    expect(clients.exchangeRateAt(new Date(now).toISOString())).toBe(925_840);
    expect(auditLog.entries()[1]).toMatchObject({
      actor: "operator",
      action: "exchange_rate.mode_set",
      details: { mode: "auto" },
    });
  });

  it("journals a mode only when it changes", () => {
    const feed = feedWith();
    feed.setMode("auto");
    expect(auditLog.entries()).toEqual([]);
    feed.setByHand(900_000);
    feed.setByHand(910_000);
    expect(auditLog.entries().map((entry) => entry.action)).toEqual([
      "exchange_rate.set",
      "exchange_rate.set",
      "exchange_rate.mode_set",
    ]);
  });

  it("keeps an instance that had a rate before it in the manual mode", async () => {
    clients.setExchangeRate(900_000);
    const feed = feedWith();
    expect(feed.status().mode).toBe("manual");
    expect(await feed.updateIfDue()).toBeNull();
    expect(requests).toBe(0);
    // Its mode is kept from then on, rates or not.
    expect(feedWith().status().mode).toBe("manual");
  });
});

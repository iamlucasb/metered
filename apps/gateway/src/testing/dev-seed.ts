import {
  generateRequestSigningKeys,
  type PriceList,
  type Provider,
} from "@iamlucasb/metered-protocol";
import { createPricer, NO_USAGE, type Usage } from "../pricing";
import type { CallOutcome, Store } from "../store";

// Development support: fictitious usage records and consumption reports for
// a local gateway, so the admin has something to show. Example apps, example
// models, random refs; never real data. Deterministic: the same `now` gives
// the same records.

/** A small seeded random generator (mulberry32). */
function randomFrom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) =>
      min + Math.floor(next() * (max - min + 1)),
    ref: () => {
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      return Array.from(
        { length: 22 },
        () => alphabet[Math.floor(next() * 64)],
      ).join("");
    },
  };
}

type Call = {
  readonly provider: Provider;
  readonly operation: string;
  readonly model: string;
  readonly usage: Usage;
};

const APPS = [
  { app: "sample-app-preprod", copiesPerMonth: 12 },
  { app: "sample-app-prod", copiesPerMonth: 36 },
  { app: "demo-app-prod", copiesPerMonth: 10 },
] as const;

/** The month `back` months before the month of `now`, `YYYY-MM`. */
function monthBefore(
  now: number,
  back: number,
): { year: number; month: number } {
  const date = new Date(now);
  const index = date.getUTCFullYear() * 12 + date.getUTCMonth() - back;
  return { year: Math.floor(index / 12), month: index % 12 };
}

/**
 * Records three months of fictitious calls (this month up to `now`, and the
 * two before) for three example apps, priced with `priceList`, and the
 * consumption report of most copies (a few never finish); adds an app key
 * and a signing key per app (its private half thrown away), so that the
 * admin's example clients are ready. Returns how many usage records it
 * wrote.
 */
export function seedDevUsage(
  store: Pick<
    Store,
    "addAppKey" | "addAppSigningKey" | "recordUsage" | "recordConsumptionReport"
  >,
  priceList: PriceList,
  now: number,
): number {
  const random = randomFrom(20300101);
  const pricer = createPricer(priceList);
  const keyIds = new Map<string, number>();
  for (const { app } of APPS) {
    keyIds.set(app, store.addAppKey(app).id);
    store.addAppSigningKey(app, generateRequestSigningKeys().publicKey);
  }
  let written = 0;

  function record(at: number, app: string, refs: [string, string], call: Call) {
    if (at > now) return;
    const roll = random.next();
    const [status, outcome]: [number, CallOutcome] =
      roll < 0.03
        ? [429, "completed"]
        : roll < 0.04
          ? [502, "upstream_error"]
          : roll < 0.045
            ? [504, "timeout"]
            : [200, "completed"];
    const usage = status === 200 ? call.usage : NO_USAGE;
    // A provider that did not answer in time may have billed the call.
    const usageUnknown = outcome === "timeout";
    store.recordUsage({
      at: new Date(at).toISOString(),
      app,
      keyId: keyIds.get(app) ?? 0,
      copyRef: refs[0],
      attemptRef: refs[1],
      provider: call.provider,
      operation: call.operation,
      model: call.model,
      status,
      outcome,
      durationMs: random.int(400, 90_000),
      usage,
      usageUnknown,
      costMicroUsd: usageUnknown
        ? null
        : pricer.costOf(call.provider, call.model, usage),
      priceListVersion: pricer.version,
    });
    written += 1;
  }

  const ocrPage = (): Call =>
    random.next() < 0.04
      ? {
          provider: "gemini",
          operation: "generateContent",
          model: "example-gemini-new-model",
          usage: {
            ...NO_USAGE,
            inputTokens: random.int(1500, 2500),
            outputTokens: random.int(300, 900),
          },
        }
      : {
          provider: "gemini",
          operation: "generateContent",
          model: "example-gemini-vision-model",
          usage: {
            ...NO_USAGE,
            inputTokens: random.int(1500, 2500),
            cachedInputTokens: random.int(0, 800),
            outputTokens: random.int(300, 900),
          },
        };
  const review = (): Call => ({
    provider: "openai",
    operation: "responses",
    model: "example-openai-text-model",
    usage: {
      ...NO_USAGE,
      inputTokens: random.int(8_000, 30_000),
      cachedInputTokens: random.int(0, 6_000),
      outputTokens: random.int(1_500, 6_000),
    },
  });
  const subjectOcr = (): Call => ({
    provider: "mistral",
    operation: "ocr",
    model: "example-mistral-ocr-model",
    usage: { ...NO_USAGE, units: random.int(2, 12) },
  });
  const embedding = (): Call => ({
    provider: "mistral",
    operation: "embeddings",
    model: "example-mistral-embedding-model",
    usage: { ...NO_USAGE, inputTokens: random.int(200, 4_000) },
  });

  for (let back = 2; back >= 0; back -= 1) {
    const { year, month } = monthBefore(now, back);
    for (const { app, copiesPerMonth } of APPS) {
      for (let copy = 0; copy < copiesPerMonth; copy += 1) {
        const copyRef = random.ref();
        let at = Date.UTC(
          year,
          month,
          random.int(1, 28),
          random.int(7, 19),
          random.int(0, 59),
        );
        const attempts = random.next() < 0.15 ? 2 : 1;
        let refs: [string, string] = [copyRef, ""];
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          refs = [copyRef, random.ref()];
          const pages = random.int(2, 12);
          for (let page = 0; page < pages; page += 1) {
            at += random.int(5_000, 40_000);
            record(at, app, refs, ocrPage());
          }
          at += random.int(10_000, 60_000);
          record(at, app, refs, review());
          at += random.int(60_000, 600_000);
        }
        // Most copies finish and are reported; a few fail in the app.
        const reportedAt = at + random.int(1_000, 30_000);
        if (random.next() < 0.95 && reportedAt <= now) {
          store.recordConsumptionReport(
            app,
            {
              copyRef,
              attemptRef: refs[1],
              finishedAt: new Date(at).toISOString(),
            },
            new Date(reportedAt).toISOString(),
          );
        }
      }
      // Calls tied to no copy: reference material read once in a while.
      for (let i = 0; i < 4; i += 1) {
        const at = Date.UTC(year, month, random.int(1, 28), random.int(7, 19));
        record(at, app, ["internal", "internal"], subjectOcr());
        record(at + 30_000, app, ["internal", "internal"], embedding());
      }
    }
  }
  return written;
}

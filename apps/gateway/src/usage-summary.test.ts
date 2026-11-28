import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_USAGE, type Usage } from "./pricing";
import { openStore, type Store, type UsageRecord } from "./store";
import { runUsageSummary } from "./usage-summary";

let dir: string;
let store: Store;

const COPY_REF = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";

function record(
  at: string,
  fields: Partial<Omit<UsageRecord, "usage">> & { usage?: Partial<Usage> },
): UsageRecord {
  return {
    at,
    app: "sample-app",
    keyId: 1,
    copyRef: COPY_REF,
    attemptRef: COPY_REF,
    provider: "openai",
    operation: "responses",
    model: "text-model-a",
    status: 200,
    outcome: "completed",
    durationMs: 1200,
    usageUnknown: false,
    costMicroUsd: 0,
    priceListVersion: "test-1",
    ...fields,
    usage: { ...NO_USAGE, ...fields.usage },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metered-summary-"));
  store = openStore(join(dir, "gateway.sqlite"));
  store.recordUsage(
    record("2030-01-03T10:00:00.000Z", {
      usage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 },
      costMicroUsd: 1_250_000,
    }),
  );
  store.recordUsage(
    record("2030-01-31T23:59:59.999Z", {
      usage: { inputTokens: 500, cacheWriteTokens: 100, outputTokens: 25 },
      costMicroUsd: 2_500_001,
      priceListVersion: "test-2",
    }),
  );
  store.recordUsage(
    record("2030-01-15T08:00:00.000Z", {
      provider: "mistral",
      operation: "ocr",
      model: "ocr-model-a",
      usage: { units: 3 },
      costMicroUsd: 6000,
    }),
  );
  store.recordUsage(
    record("2030-01-16T08:00:00.000Z", {
      provider: "mistral",
      operation: "ocr",
      model: "ocr-model-new",
      usage: { units: 2 },
      costMicroUsd: null,
    }),
  );
  store.recordUsage(
    record("2030-01-17T08:00:00.000Z", {
      provider: "gemini",
      operation: "streamGenerateContent",
      model: "vision-model-a",
      outcome: "aborted",
      usage: { inputTokens: 700 },
      usageUnknown: true,
      costMicroUsd: null,
    }),
  );
  // Another month: left out.
  store.recordUsage(
    record("2030-02-01T00:00:00.000Z", {
      usage: { inputTokens: 999_999 },
      costMicroUsd: 9_999_999,
    }),
  );
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function linesOf(output: string): string[] {
  return output.split("\n");
}

describe("usage summary", () => {
  it("totals the month per provider and model: calls, raw usage, cost in dollars", () => {
    const result = runUsageSummary(["--month", "2030-01"], store);
    expect(result.exitCode).toBe(0);
    const lines = linesOf(result.output);
    expect(lines).toContain(
      [
        "provider",
        "model",
        "calls",
        "calls without price",
        "calls with unknown usage",
        "input tokens",
        "cached input tokens",
        "cache write tokens",
        "output tokens",
        "units",
        "cost USD",
      ].join("\t"),
    );
    expect(lines).toContain(
      "openai\ttext-model-a\t2\t0\t0\t1500\t400\t100\t75\t0\t3.750001",
    );
    expect(lines).toContain(
      "mistral\tocr-model-a\t1\t0\t0\t0\t0\t0\t0\t3\t0.006000",
    );
  });

  it("counts the calls without a price, and leaves them out of the cost", () => {
    const lines = linesOf(
      runUsageSummary(["--month", "2030-01"], store).output,
    );
    expect(lines).toContain(
      "mistral\tocr-model-new\t1\t1\t0\t0\t0\t0\t0\t2\t0.000000",
    );
  });

  it("counts the calls with unknown usage apart, and leaves them out of the cost", () => {
    const result = runUsageSummary(["--month", "2030-01"], store);
    const lines = linesOf(result.output);
    expect(lines).toContain(
      "gemini\tvision-model-a\t1\t0\t1\t700\t0\t0\t0\t0\t0.000000",
    );
    expect(result.output).toContain(
      "1 call with unknown usage: the provider may have billed more than the cost shown.",
    );
  });

  it("totals each provider and the whole month", () => {
    const lines = linesOf(
      runUsageSummary(["--month", "2030-01"], store).output,
    );
    expect(lines).toContain(
      "mistral\tall models\t2\t1\t0\t0\t0\t0\t0\t5\t0.006000",
    );
    expect(lines).toContain(
      "openai\tall models\t2\t0\t0\t1500\t400\t100\t75\t0\t3.750001",
    );
    expect(lines).toContain(
      "all\tall models\t5\t1\t1\t2200\t400\t100\t75\t5\t3.756001",
    );
  });

  it("names the price list versions the month was priced with", () => {
    expect(runUsageSummary(["--month", "2030-01"], store).output).toContain(
      "Price list versions: test-1, test-2",
    );
  });

  it("shows no ref and no app", () => {
    const output = runUsageSummary(["--month", "2030-01"], store).output;
    expect(output).not.toContain(COPY_REF);
    expect(output).not.toContain("sample-app");
  });

  it("says when the month has no calls", () => {
    const result = runUsageSummary(["--month", "2029-12"], store);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("No calls in 2029-12.");
  });

  it.each([
    [[]],
    [["--month"]],
    [["--month", "2030-13"]],
    [["--month", "january"]],
  ])("refuses %j and shows its usage", (args) => {
    const result = runUsageSummary(args, store);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("bun run usage:summary --month YYYY-MM");
  });
});

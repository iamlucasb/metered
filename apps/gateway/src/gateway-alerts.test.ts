import { gatewayAlertsSchema } from "@iamlucasb/metered-protocol";
import { describe, expect, it } from "vitest";
import { createGatewayAlertCounter } from "./gateway-alerts";

describe("gateway alert counter", () => {
  it("adds up each alert under its details, and keeps its run's id and start", () => {
    const counter = createGatewayAlertCounter({
      now: () => Date.UTC(2030, 0, 15, 8, 0, 0),
    });
    counter.count({ kind: "call_refused", reason: "credits_exhausted" });
    counter.count({ kind: "call_refused", reason: "credits_exhausted" }, 4);
    counter.count({ kind: "call_refused", reason: "invalid_app_key" });
    const read = gatewayAlertsSchema.parse(counter.read());
    expect(read.startedAt).toBe("2030-01-15T08:00:00.000Z");
    expect(read.counts).toEqual([
      { kind: "call_refused", reason: "credits_exhausted", count: 5 },
      { kind: "call_refused", reason: "invalid_app_key", count: 1 },
    ]);
    expect(createGatewayAlertCounter().read().runId).not.toBe(read.runId);
  });

  it("counts a new model past its most entries under no model, so memory stays bounded and no alert is lost", () => {
    const counter = createGatewayAlertCounter({ maxEntries: 2 });
    for (const model of ["model-a", "model-b", "model-c", "model-d"]) {
      counter.count({ kind: "price_missing", provider: "openai", model });
    }
    counter.count({
      kind: "price_missing",
      provider: "openai",
      model: "model-a",
    });
    expect(counter.read().counts).toEqual([
      { kind: "price_missing", provider: "openai", model: "model-a", count: 2 },
      { kind: "price_missing", provider: "openai", model: "model-b", count: 1 },
      { kind: "price_missing", provider: "openai", model: null, count: 2 },
    ]);
  });
});

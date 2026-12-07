import { randomBytes } from "node:crypto";
import {
  alertModelSchema,
  type GatewayAlertCount,
  type GatewayAlerts,
} from "@iamlucasb/metered-protocol";

/** One alert as the gateway meets it, before it is counted. */
export type GatewayAlert = GatewayAlertCount extends infer Count
  ? Count extends GatewayAlertCount
    ? Omit<Count, "count">
    : never
  : never;

/**
 * The alerts the admin mails the operator about (ADR 0040), counted in
 * memory since the gateway started: nothing is written on a call's path.
 * Each alert is counted under its codes, app, key and model only; a model
 * name that is not a model id is counted under no model, so nothing an app
 * sent reaches the admin's mails (ADR 0005).
 */
export type GatewayAlertCounter = {
  /** Counts `alert` `times` times. */
  count(alert: GatewayAlert, times?: number): void;
  /** The counts so far, under this run's id. */
  read(): GatewayAlerts;
};

/**
 * The most entries with a model: past it, a new model is counted under no
 * model. Apps, keys, reasons and outcomes are few; only models could grow.
 */
const MAX_ENTRIES = 500;

const withoutModel = (alert: GatewayAlert): GatewayAlert =>
  "model" in alert ? { ...alert, model: null } : alert;

export function createGatewayAlertCounter(
  options: { readonly now?: () => number; readonly maxEntries?: number } = {},
): GatewayAlertCounter {
  const runId = randomBytes(16).toString("base64url");
  const startedAt = new Date((options.now ?? Date.now)()).toISOString();
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const counts = new Map<string, GatewayAlertCount>();
  return {
    count(alert, times = 1) {
      if (times <= 0) return;
      let counted =
        "model" in alert &&
        alert.model !== null &&
        !alertModelSchema.safeParse(alert.model).success
          ? withoutModel(alert)
          : alert;
      if (counts.size >= maxEntries && !counts.has(JSON.stringify(counted))) {
        counted = withoutModel(counted);
      }
      const key = JSON.stringify(counted);
      const held = counts.get(key);
      counts.set(
        key,
        held === undefined
          ? ({ ...counted, count: times } as GatewayAlertCount)
          : { ...held, count: held.count + times },
      );
    },
    read: () => ({ runId, startedAt, counts: [...counts.values()] }),
  };
}

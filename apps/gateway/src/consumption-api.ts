import {
  CONSUMPTION_API_PATHS,
  type ConsumptionReceipt,
  type CreditBalance,
  consumptionReportSchema,
  createSignedRequestVerifier,
  IDEMPOTENCY_KEY_HEADER,
  monthSchema,
  type Statement,
} from "@metered/protocol";
import { Hono } from "hono";
import type { LogLine } from "./gateway";
import type { KeyOwner, Store } from "./store";

export type ConsumptionApiDependencies = {
  readonly store: Pick<
    Store,
    | "appOfKey"
    | "appSigningKeys"
    | "recordConsumptionReport"
    | "creditBalance"
    | "statement"
  >;
  readonly log: (line: LogLine) => void;
  readonly now?: () => number;
};

type ConsumptionEnv = {
  Variables: { owner: KeyOwner; body: Uint8Array };
};

/** A report is a few refs: anything larger is not one. */
const MAX_BODY_BYTES = 16 * 1024;

function apiError(status: number, type: string, message: string): Response {
  return Response.json({ error: { type, message } }, { status });
}

/**
 * The consumption routes of the relay port (ADR 0019): a consuming app
 * reports its finished copies and reads its client's balance and statement.
 * Each request needs the app key and a signature by one of the app's
 * signing keys, under the app's own name. Answers and logs hold refs,
 * counts and amounts, never content (ADR 0005).
 */
export function createConsumptionApi(
  dependencies: ConsumptionApiDependencies,
): Hono<ConsumptionEnv> {
  const { store, log } = dependencies;
  const now = dependencies.now ?? Date.now;
  const verifier = createSignedRequestVerifier(
    (keyId) => store.appSigningKeys(keyId),
    now,
  );
  const app = new Hono<ConsumptionEnv>();

  function refused(status: number, type: string, message: string): Response {
    log({
      level: "warn",
      msg: "consumption request refused",
      status,
      reason: type,
    });
    return apiError(status, type, message);
  }

  const paths = Object.values(CONSUMPTION_API_PATHS);
  for (const path of paths) {
    app.use(path, async (c, next) => {
      const bearer = /^Bearer\s+(\S+)$/i.exec(
        c.req.header("authorization") ?? "",
      );
      const owner = store.appOfKey(bearer?.[1] ?? "");
      if (owner === null) {
        return refused(401, "invalid_app_key", "Missing or invalid app key.");
      }
      if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) {
        return refused(413, "request_too_large", "The request is too large.");
      }
      const check = await verifier.verify(c.req.raw);
      if (!check.ok || check.keyId !== owner.app) {
        return refused(
          401,
          "unsigned_request",
          "The request must be signed with one of the app's signing keys.",
        );
      }
      c.set("owner", owner);
      c.set("body", check.body);
      await next();
    });
  }

  app.post(CONSUMPTION_API_PATHS.consumptions, (c) => {
    const owner = c.get("owner");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(c.get("body")));
    } catch {
      value = undefined;
    }
    const report = consumptionReportSchema.safeParse(value);
    if (!report.success) {
      return refused(
        400,
        "invalid_consumption_report",
        "A report holds copyRef, attemptRef and finishedAt (UTC), nothing else.",
      );
    }
    if (c.req.header(IDEMPOTENCY_KEY_HEADER) !== report.data.copyRef) {
      return refused(
        400,
        "invalid_idempotency_key",
        `${IDEMPOTENCY_KEY_HEADER} must be the copy ref.`,
      );
    }
    const result = store.recordConsumptionReport(
      owner.app,
      report.data,
      new Date(now()).toISOString(),
    );
    if (result.kind === "conflict") {
      return refused(
        409,
        "idempotency_key_reused",
        "This copy was reported already, with another attempt or time.",
      );
    }
    log({
      level: "info",
      msg: "consumption reported",
      app: owner.app,
      copyRef: result.receipt.copyRef,
      attemptRef: result.receipt.attemptRef,
      costMicroUsd: result.costMicroUsd,
      calls: result.calls,
      replayed: result.replayed,
    });
    return c.json<ConsumptionReceipt>(result.receipt, 201);
  });

  app.get(CONSUMPTION_API_PATHS.balance, (c) => {
    const balance = store.creditBalance(c.get("owner").app);
    if (balance === null) {
      return apiError(
        503,
        "balance_unknown",
        "The admin has not sent a balance for this app yet.",
      );
    }
    return c.json<CreditBalance>(balance);
  });

  app.get(CONSUMPTION_API_PATHS.statement, (c) => {
    const month = monthSchema.safeParse(c.req.query("month"));
    if (!month.success) {
      return refused(400, "invalid_month", "month must be YYYY-MM.");
    }
    return c.json<Statement>(store.statement(c.get("owner").app, month.data));
  });

  return app;
}

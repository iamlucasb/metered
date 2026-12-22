import {
  type AppKeyLimits,
  type MeteredErrorType,
  type Provider,
  readUsageRefs,
} from "@iamlucasb/metered-protocol";
import { Hono } from "hono";
import { type CallBytes, createBytesInFlight } from "./bytes-in-flight";
import { checkBody, refusalBeforeBody } from "./call-checks";
import type { Config } from "./config";
import {
  type ConsumptionApiDependencies,
  createConsumptionApi,
} from "./consumption-api";
import type { GatewayAlertCounter } from "./gateway-alerts";
import {
  balanceHeaders,
  type LiveBalance,
  liveBalanceOf,
  NO_LIVE_BALANCE,
} from "./live-balance";
import {
  creditsExhausted,
  meteredError,
  newRequestId,
  type PlainMeteredErrorType,
} from "./metered-error";
import { NO_USAGE, type Pricer } from "./pricing";
import type { CallOutcome, Store, UsageRecord } from "./store";
import { createUpstream, type Upstream, type UpstreamCall } from "./upstream";
import {
  createUsageReader,
  type UsageReader,
  type UsageReading,
} from "./usage-reader";

/**
 * One log line: metadata only (ADR 0005). Never a body, a prompt, an
 * output, a key or a header value other than the refs.
 */
export type LogLine = {
  readonly level: "info" | "warn" | "error";
  readonly msg: string;
} & LogFields;

type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export type GatewayDependencies = {
  readonly config: Config;
  readonly store: Pick<
    Store,
    | "appOfKey"
    | "appKeyLimits"
    | "keySpend"
    | "recordCallStart"
    | "recordUsage"
    | "endInterruptedCalls"
    | "clientSpend"
  > &
    ConsumptionApiDependencies["store"];
  readonly pricer: Pricer;
  readonly log: (line: LogLine) => void;
  /** Counts the alerts the admin mails the operator about (ADR 0040). */
  readonly alerts: Pick<GatewayAlertCounter, "count">;
  /** The providers; defaults to the ones of `config`. */
  readonly upstream?: Upstream;
};

/**
 * The only headers of the app's request that reach the provider (ADR 0022):
 * the content headers, and OpenAI's beta header on OpenAI. Anything else
 * (another project, organisation or method, the app's user agent) stays at
 * the gateway; the provider's credentials are the operator's.
 */
const FORWARDED_REQUEST_HEADERS: Readonly<Record<Provider, readonly string[]>> =
  {
    openai: ["content-type", "accept", "openai-beta"],
    gemini: ["content-type", "accept"],
    mistral: ["content-type", "accept"],
  };

/**
 * The only headers of the provider's response the app gets: the content
 * type and cache policy, when to retry, and the provider's request id. The
 * operator's organisation, project, rate limits and the provider's servers
 * stay at the gateway.
 */
const RELAYED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
  "x-request-id",
];

function forwardedRequestHeaders(
  provider: Provider,
  headers: Headers,
  token: string,
): Headers {
  const forwarded = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS[provider]) {
    const value = headers.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  forwarded.set("authorization", `Bearer ${token}`);
  return forwarded;
}

/**
 * The provider's allowed headers, and the client's live balance in the
 * gateway's own headers (ADR 0032): the body is not touched.
 */
function relayedResponseHeaders(
  headers: Headers,
  balance: LiveBalance,
): Headers {
  const relayed = new Headers();
  for (const name of RELAYED_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value !== null) relayed.set(name, value);
  }
  for (const [name, value] of Object.entries(balanceHeaders(balance))) {
    relayed.set(name, value);
  }
  return relayed;
}

/** The app key, sent as a bearer token or as a Gemini API key. */
function appKeyOf(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "");
  return bearer?.[1] ?? headers.get("x-goog-api-key");
}

/** How reading the request body ended. */
type BodyRead =
  | { readonly kind: "read"; readonly body: Uint8Array }
  | { readonly kind: "too-large" }
  /** The gateway's cap on bytes in flight has no room for it. */
  | { readonly kind: "no-room" }
  | { readonly kind: "cut" }
  | { readonly kind: "timeout" };

/**
 * The request body, read as it comes: refused as soon as it passes
 * `maxBytes`, with or without a length, or the room left under the
 * gateway's cap on bytes in flight, and given up after `deadlineMs`.
 */
async function readBody(
  request: Request,
  maxBytes: number,
  bytes: CallBytes,
  deadlineMs: number,
): Promise<BodyRead> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    return { kind: "too-large" };
  }
  if (request.body === null) return { kind: "read", body: new Uint8Array() };
  const reader = request.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, deadlineMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return { kind: "timeout" };
      if (done) return { kind: "read", body: Buffer.concat(chunks) };
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { kind: "too-large" };
      }
      if (!bytes.take(value.byteLength)) {
        await reader.cancel();
        return { kind: "no-room" };
      }
      chunks.push(value);
    }
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "cut" };
  } finally {
    clearTimeout(timer);
  }
}

/** The idle timeout of a connection, in seconds, until its app key is checked. */
const IDLE_TIMEOUT_SECONDS = 30;

/**
 * The options of the gateway's server: a short idle timeout for
 * connections that have not shown a valid app key, and a cap on the body.
 * A call with a valid key lifts its own idle timeout: the gateway's
 * deadline ends it instead (`UPSTREAM_TIMEOUT_MS`).
 */
export function gatewayServerOptions(config: Config) {
  return {
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    maxRequestBodySize: config.maxBodyBytes + 1024 * 1024,
  } as const;
}

/** Bun's server, which Bun passes to `fetch` and Hono keeps as its env. */
type RequestTimeouts = { timeout(request: Request, seconds: number): void };

function requestTimeoutsOf(env: unknown): RequestTimeouts | null {
  return typeof env === "object" &&
    env !== null &&
    "timeout" in env &&
    typeof env.timeout === "function"
    ? (env as RequestTimeouts)
    : null;
}

/**
 * Whether the provider may have billed a call whose usage the gateway did
 * not read in full: a success without usage, or a call cut before its end
 * (by the app, the timeout or the provider) once the provider had it. An
 * error response without usage cost nothing; a call the provider never
 * received either.
 */
function isUsageUnknown(
  status: number,
  outcome: CallOutcome,
  reading: UsageReading,
): boolean {
  const succeeded = status >= 200 && status < 300;
  if (outcome === "completed") return succeeded && !reading.found;
  return succeeded || outcome === "aborted" || outcome === "timeout";
}

/** A rolling window of a safety cap. */
type CapWindow = "24h" | "30d";

const CAP_WINDOW_NAMES: Readonly<Record<CapWindow, string>> = {
  "24h": "the last 24 hours",
  "30d": "the last 30 days",
};

/**
 * The window whose safety cap a new call would pass (ADR 0024): the cost of
 * the key's calls in the window, the calls in flight already recorded as
 * started included, plus the reserved cost of each call in flight not yet
 * recorded and of the new one. Null when both caps hold.
 */
function passedCapWindow(
  limits: AppKeyLimits,
  spend: {
    readonly lastDayMicroUsd: number;
    readonly last30DaysMicroUsd: number;
  },
  callsNotRecorded: number,
): CapWindow | null {
  const reserved = limits.reservedCostPerCallMicroUsd * (callsNotRecorded + 1);
  if (spend.lastDayMicroUsd + reserved > limits.safetyCapPerDayMicroUsd) {
    return "24h";
  }
  if (spend.last30DaysMicroUsd + reserved > limits.safetyCapPer30DaysMicroUsd) {
    return "30d";
  }
  return null;
}

/** Errors carry no content; only their kind and code are logged. */
function errorFields(error: unknown): LogFields {
  const name = error instanceof Error ? error.name : "unknown";
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : null;
  return { error: name, errorCode: code };
}

/** A key's calls in flight, and how many of them have no started record. */
type KeyCalls = { readonly calls: number; readonly notRecorded: number };

/** One call in flight, as its key counts it. */
type CallInFlight = {
  /** Its started record is written: the file reserves it from now on. */
  recorded(): void;
  /** It has ended, or was refused. */
  leave(): void;
};

/**
 * The calls in flight of each key: their count against the key's
 * concurrency limit, and those not recorded yet, which only memory
 * reserves against its safety caps (ADR 0024, ADR 0034).
 */
function createCallsInFlight() {
  const byKey = new Map<number, KeyCalls>();
  const change = (keyId: number, calls: number, notRecorded: number) => {
    const held = byKey.get(keyId) ?? { calls: 0, notRecorded: 0 };
    const changed = {
      calls: held.calls + calls,
      notRecorded: held.notRecorded + notRecorded,
    };
    if (changed.calls === 0) byKey.delete(keyId);
    else byKey.set(keyId, changed);
  };
  return {
    of(keyId: number): KeyCalls {
      return byKey.get(keyId) ?? { calls: 0, notRecorded: 0 };
    },
    enter(keyId: number): CallInFlight {
      change(keyId, 1, 1);
      let recorded = false;
      return {
        recorded() {
          if (recorded) return;
          recorded = true;
          change(keyId, 0, -1);
        },
        leave() {
          change(keyId, -1, recorded ? 0 : -1);
        },
      };
    },
  };
}

/**
 * The gateway: checks the app key and the refs, relays the call to its
 * provider unchanged, streams the response back unchanged, and writes one
 * usage record when the call is sent, replaced when the response ends,
 * however it ends (ADR 0034). As it starts, it ends the calls a stopped
 * gateway left in flight.
 */
export function createGateway(dependencies: GatewayDependencies): Hono {
  const { config, store, pricer, log, alerts } = dependencies;
  const upstream = dependencies.upstream ?? createUpstream(config);
  const interrupted = store.endInterruptedCalls(new Date().toISOString());
  if (interrupted.calls > 0) {
    log({ level: "warn", msg: "calls interrupted", ...interrupted });
    alerts.count(
      {
        kind: "calls_interrupted",
        oldestStartedAt: interrupted.oldestStartedAt ?? "",
      },
      interrupted.calls,
    );
  }
  const callsInFlight = createCallsInFlight();
  const bytesInFlight = createBytesInFlight(config.maxBytesInFlight);

  async function relay(
    request: Request,
    timeouts: RequestTimeouts | null,
  ): Promise<Response> {
    const requestId = newRequestId();
    const logged = (
      response: Response,
      reason: MeteredErrorType,
      fields: LogFields = {},
    ) => {
      log({
        level: "warn",
        msg: "call refused",
        status: response.status,
        reason,
        ...fields,
        requestId,
      });
      alerts.count({ kind: "call_refused", reason });
      return response;
    };
    const refused = (
      type: PlainMeteredErrorType,
      message: string,
      fields: LogFields = {},
    ) => logged(meteredError(type, message, requestId), type, fields);
    const owner = store.appOfKey(appKeyOf(request.headers) ?? "");
    if (owner === null) {
      return refused("invalid_app_key", "Missing or invalid app key.");
    }
    // A provider may stay silent for minutes (reasoning, OCR): the call's
    // own deadlines end it, not the connection's idle timeout.
    timeouts?.timeout(request, 0);
    const url = new URL(request.url);
    const match = upstream.match(url.pathname, url.search);
    if (match.kind === "unknown") {
      return refused("unknown_route", "No such route on the gateway.");
    }
    const refs = readUsageRefs(request.headers);
    if (!refs.ok) return refused("invalid_usage_ref", refs.reason);
    if (match.kind === "not-configured") {
      return refused(
        "provider_not_configured",
        `The gateway has no credentials for ${match.provider}.`,
      );
    }
    if (match.kind === "region-not-served") {
      return refused(
        "region_not_served",
        `The gateway does not serve this region for ${match.provider}.`,
        { provider: match.provider, region: match.region },
      );
    }
    const call = match.call;
    const early = refusalBeforeBody(call, url.search, request.headers);
    if (early !== null) return refused(early.type, early.message);
    const limits = store.appKeyLimits(owner.keyId);
    const operation = `${call.provider}/${call.operation}`;
    if (
      limits.operations !== null &&
      !(limits.operations as readonly string[]).includes(operation)
    ) {
      return refused(
        "operation_not_allowed",
        "This app key may not call this operation.",
      );
    }
    // Every new call of the client's apps, internal ones included, needs a
    // live balance not under its threshold; calls in flight finish.
    const live = liveBalanceOf(store, owner.app);
    if (live.kind !== "live") {
      const { type, message } = NO_LIVE_BALANCE[live.kind];
      return refused(type, message);
    }
    if (live.balance.blocked) {
      return logged(
        creditsExhausted(live.balance, requestId),
        "credits_exhausted",
      );
    }
    // The balance as the response starts: calls ended meanwhile deducted.
    const balanceNow = (): LiveBalance => {
      const now = liveBalanceOf(store, owner.app);
      return now.kind === "live" ? now.balance : live.balance;
    };
    const inFlight = callsInFlight.of(owner.keyId);
    if (inFlight.calls >= config.maxConcurrentCallsPerKey) {
      return refused(
        "too_many_concurrent_calls",
        "Too many calls in flight for this app key.",
      );
    }
    const capWindow = passedCapWindow(
      limits,
      store.keySpend(
        owner.keyId,
        Date.now(),
        limits.reservedCostPerCallMicroUsd,
      ),
      inFlight.notRecorded,
    );
    if (capWindow !== null) {
      log({
        level: "warn",
        msg: "safety cap reached",
        app: owner.app,
        keyId: owner.keyId,
        window: capWindow,
        requestId,
      });
      alerts.count({
        kind: "safety_cap_reached",
        app: owner.app,
        keyId: owner.keyId,
        window: capWindow,
      });
      return refused(
        "safety_cap_reached",
        `This app key has reached its safety cap for ${CAP_WINDOW_NAMES[capWindow]}.`,
      );
    }
    // Counted before the body is read, so a key holds at most its limit of
    // bodies in memory at once; until it ends, the call counts against the
    // safety caps at the reserved cost. Its bytes count against the
    // gateway's cap until then too (ADR 0034).
    const keyCall = callsInFlight.enter(owner.keyId);
    const callBytes = bytesInFlight.hold();
    const release = () => {
      keyCall.leave();
      callBytes.release();
    };
    const refusedInFlight = (type: PlainMeteredErrorType, message: string) => {
      release();
      return refused(type, message);
    };

    const read = await readBody(
      request,
      config.maxBodyBytes,
      callBytes,
      config.upstreamTimeoutMs,
    );
    switch (read.kind) {
      case "too-large":
        return refusedInFlight(
          "request_too_large",
          `The request is larger than ${config.maxBodyBytes} bytes.`,
        );
      case "no-room":
        return refusedInFlight(
          "too_many_concurrent_calls",
          "Too many bytes in flight on the gateway.",
        );
      case "cut":
        return refusedInFlight("request_not_read", "The request body was cut.");
      case "timeout":
        return refusedInFlight(
          "request_timeout",
          "The request body did not arrive in time.",
        );
    }
    const body = read.body;
    const checked = checkBody(call, body);
    if (checked.kind === "refused") {
      return refusedInFlight(checked.refusal.type, checked.refusal.message);
    }
    if (
      limits.models !== null &&
      !limits.models.includes(`${call.provider}/${checked.model}`)
    ) {
      return refusedInFlight(
        "model_not_allowed",
        "This app key may not use this model.",
      );
    }
    if (
      !limits.allowUnpricedModels &&
      !pricer.hasPrice(call.provider, checked.model)
    ) {
      return refusedInFlight(
        "model_not_priced",
        "The gateway has no price for this model.",
      );
    }

    // A trace before anything reaches the provider: if the gateway stops
    // before the call ends, the record stays, as unknown usage (ADR 0034).
    let startedId: number | null = null;
    try {
      startedId = store.recordCallStart({
        at: new Date().toISOString(),
        app: owner.app,
        keyId: owner.keyId,
        copyRef: refs.copyRef,
        attemptRef: refs.attemptRef,
        provider: call.provider,
        operation: call.operation,
        model: call.model ?? checked.model,
        priceListVersion: pricer.version,
      });
      keyCall.recorded();
    } catch (error) {
      log({
        level: "error",
        msg: "usage record not written",
        app: owner.app,
        keyId: owner.keyId,
        copyRef: refs.copyRef,
        attemptRef: refs.attemptRef,
        provider: call.provider,
        operation: call.operation,
        outcome: "started",
        ...errorFields(error),
      });
    }

    const started = performance.now();
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
      // A response under way ends here, even if the app has stopped reading.
      if (status !== 0) finish("timeout");
    }, config.upstreamTimeoutMs);
    const onClientAbort = () => abort.abort();
    request.signal.addEventListener("abort", onClientAbort);

    let status = 0;
    let reader: UsageReader | null = null;
    let finished = false;
    const finish = (outcome: CallOutcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      request.signal.removeEventListener("abort", onClientAbort);
      release();
      meter({
        startedId,
        call,
        app: owner.app,
        keyId: owner.keyId,
        copyRef: refs.copyRef,
        attemptRef: refs.attemptRef,
        status,
        outcome,
        durationMs: Math.round(performance.now() - started),
        reader,
      });
    };
    const failedOutcome = (): CallOutcome =>
      timedOut
        ? "timeout"
        : request.signal.aborted
          ? "aborted"
          : "upstream_error";

    let response: Response;
    try {
      const token = await upstream.credentials(call.provider);
      response = await fetch(call.url, {
        method: "POST",
        headers: forwardedRequestHeaders(call.provider, request.headers, token),
        body,
        signal: abort.signal,
        // Only the timer above ends a silent call: Bun's own limit would
        // show as a provider never reached, so a call that cost nothing.
        timeout: false,
        redirect: "manual",
      });
    } catch (error) {
      const outcome = failedOutcome();
      status = outcome === "timeout" ? 504 : outcome === "aborted" ? 499 : 502;
      log({
        level: "error",
        msg: "provider unreachable",
        provider: call.provider,
        ...errorFields(error),
        requestId,
      });
      finish(outcome);
      return outcome === "timeout"
        ? meteredError(
            "provider_timeout",
            "The provider did not answer in time.",
            requestId,
          )
        : meteredError(
            "provider_unreachable",
            "The provider could not be reached.",
            requestId,
          );
    }

    status = response.status;
    if (response.body === null) {
      finish("completed");
      return new Response(null, {
        status: response.status,
        headers: relayedResponseHeaders(response.headers, balanceNow()),
      });
    }
    const usageReader = createUsageReader(
      call,
      response.headers.get("content-type"),
      config.maxBodyBytes,
      callBytes,
    );
    reader = usageReader;
    const source = response.body.getReader();
    const relayed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await source.read();
          if (done) {
            controller.close();
            finish("completed");
            return;
          }
          usageReader.push(value);
          controller.enqueue(value);
        } catch {
          const outcome = failedOutcome();
          finish(outcome);
          log({
            level: "warn",
            msg: "provider stream cut",
            provider: call.provider,
            operation: call.operation,
            outcome,
          });
          // The app sees the connection cut, as it would from the provider.
          // Without a reason, Bun cuts it without writing to stderr: the
          // JSON line above is the only trace.
          controller.error(undefined);
        }
      },
      cancel() {
        finish("aborted");
        abort.abort();
      },
    });
    return new Response(relayed, {
      status: response.status,
      headers: relayedResponseHeaders(response.headers, balanceNow()),
    });
  }

  function meter(ended: {
    startedId: number | null;
    call: UpstreamCall;
    app: string;
    keyId: number;
    copyRef: string;
    attemptRef: string;
    status: number;
    outcome: CallOutcome;
    durationMs: number;
    reader: UsageReader | null;
  }): void {
    const reading = ended.reader?.finish() ?? {
      model: ended.call.model,
      usage: NO_USAGE,
      found: false,
    };
    const provider: Provider = ended.call.provider;
    const usageUnknown = isUsageUnknown(ended.status, ended.outcome, reading);
    const costMicroUsd = usageUnknown
      ? null
      : pricer.costOf(provider, reading.model, reading.usage);
    const record: UsageRecord = {
      at: new Date().toISOString(),
      app: ended.app,
      keyId: ended.keyId,
      copyRef: ended.copyRef,
      attemptRef: ended.attemptRef,
      provider,
      operation: ended.call.operation,
      model: reading.model,
      status: ended.status,
      outcome: ended.outcome,
      durationMs: ended.durationMs,
      usage: reading.usage,
      usageUnknown,
      costMicroUsd,
      priceListVersion: pricer.version,
    };
    const fields: LogFields = {
      at: record.at,
      app: record.app,
      keyId: record.keyId,
      copyRef: record.copyRef,
      attemptRef: record.attemptRef,
      provider: record.provider,
      operation: record.operation,
      region: ended.call.region,
      model: record.model,
      status: record.status,
      outcome: record.outcome,
      durationMs: record.durationMs,
      usageFound: reading.found,
      inputTokens: record.usage.inputTokens,
      cachedInputTokens: record.usage.cachedInputTokens,
      cacheWriteTokens: record.usage.cacheWriteTokens,
      outputTokens: record.usage.outputTokens,
      units: record.usage.units,
      usageUnknown,
      costMicroUsd: record.costMicroUsd,
      priceListVersion: record.priceListVersion,
    };
    let written = true;
    try {
      store.recordUsage(record, ended.startedId);
    } catch (error) {
      written = false;
      log({
        level: "error",
        msg: "usage record not written",
        ...fields,
        ...errorFields(error),
      });
    }
    log({ level: "info", msg: "call", ...fields, recorded: written });
    if (usageUnknown) {
      log({
        level: "warn",
        msg: "usage unknown",
        provider,
        operation: record.operation,
        model: record.model,
        status: record.status,
        outcome: record.outcome,
      });
      alerts.count({
        kind: "usage_unknown",
        provider,
        operation: record.operation,
        model: record.model,
        outcome: record.outcome,
      });
    } else if (costMicroUsd === null) {
      log({
        level: "warn",
        msg: "price missing",
        provider,
        model: reading.model,
        priceListVersion: pricer.version,
      });
      alerts.count({ kind: "price_missing", provider, model: reading.model });
    }
  }

  const app = new Hono();
  app.get("/healthz", (c) => c.text("ok"));
  app.route("/", createConsumptionApi({ store, log }));
  app.post("*", (c) => relay(c.req.raw, requestTimeoutsOf(c.env)));
  // An unexpected error may carry content in its message: only its kind is
  // logged, and the app gets no detail.
  app.onError((error) => {
    const requestId = newRequestId();
    log({
      level: "error",
      msg: "request failed",
      error: error.name,
      requestId,
    });
    return meteredError("gateway_error", "The gateway failed.", requestId);
  });
  app.all("*", () => {
    const requestId = newRequestId();
    const response = meteredError(
      "unknown_route",
      "No such route on the gateway.",
      requestId,
    );
    log({
      level: "warn",
      msg: "request refused",
      status: response.status,
      reason: "unknown_route",
      requestId,
    });
    return response;
  });
  return app;
}

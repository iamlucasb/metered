import {
  type AppKeyLimits,
  type AppKeyListing,
  type AppSigningKeyListing,
  appKeyListingsSchema,
  appSigningKeyListingsSchema,
  type ClientLiveBalance,
  type ClientState,
  type ConsumptionDebits,
  type ConsumptionReportPage,
  type CopyUsageList,
  type CreditBalances,
  clientLiveBalancesSchema,
  clientStateSchema,
  clientStatesSchema,
  consumptionReportPageSchema,
  copyUsageListSchema,
  type EndedCallsPage,
  endedCallsPageSchema,
  type GatewayAlerts,
  gatewayAlertsSchema,
  INTERNAL_API_PATHS,
  type MonthUsage,
  monthUsageSchema,
  type NewAppKey,
  newAppKeySchema,
  type PriceList,
  priceListSchema,
  type RequestSigner,
  type UsageDay,
  type UsageMonth,
  usageDaysSchema,
  usageMonthsSchema,
} from "@iamlucasb/metered-protocol";
import { z } from "zod";

/**
 * The gateway's internal API, as the admin calls it (ADR 0015): every
 * request signed with the admin's key, every answer checked against the
 * protocol's schemas.
 */
export type GatewayClient = {
  usageMonths(): Promise<UsageMonth[]>;
  monthUsage(month: string): Promise<MonthUsage>;
  /** The days of the month with calls, oldest first. */
  usageDays(month: string): Promise<UsageDay[]>;
  copyUsage(filter: {
    readonly month?: string;
    readonly ref?: string;
  }): Promise<CopyUsageList>;
  /** The text of `usage:summary --month`, tab-separated. */
  usageSummary(month: string): Promise<string>;
  appKeys(): Promise<AppKeyListing[]>;
  /** The new key: the only time the admin sees it. */
  createAppKey(app: string): Promise<NewAppKey>;
  /** False when no active key has this id. */
  revokeAppKey(id: number): Promise<boolean>;
  /** Replaces a key's limits (ADR 0024); false when no active key has this id. */
  setAppKeyLimits(id: number, limits: AppKeyLimits): Promise<boolean>;
  /** The price list the gateway prices calls with now. */
  priceList(): Promise<PriceList>;
  /**
   * Activates an approved price list on the gateway; `conflict`: the gateway
   * holds its version with other prices, and kept its list.
   */
  activatePriceList(list: PriceList): Promise<"activated" | "conflict">;
  /** The consumption reports after the id `after`, oldest first. */
  consumptionReports(after: number): Promise<ConsumptionReportPage>;
  /**
   * The calls ended after the usage record `after`, per app and copy ref
   * (ADR 0039); null: none, and the gateway's last record, to start from.
   */
  endedCalls(after: number | null): Promise<EndedCallsPage>;
  /** `refused`: debits the gateway did not take; none since ADR 0039. */
  recordConsumptionDebits(debits: ConsumptionDebits["debits"]): Promise<{
    readonly recorded: number;
    readonly refused: number;
  }>;
  /** `stale`: the gateway already holds newer balances, and kept them. */
  replaceCreditBalances(
    balances: CreditBalances,
  ): Promise<"replaced" | "stale">;
  /** The state the gateway holds for each client. */
  clientStates(): Promise<ClientState[]>;
  /** Each client's live balance, as the gateway checks its calls (ADR 0033). */
  clientLiveBalances(): Promise<ClientLiveBalance[]>;
  /** Sends a client's full state; the gateway keeps it or says why not. */
  sendClientState(state: ClientState): Promise<ClientStateAnswer>;
  /** The alerts the gateway counted since it started (ADR 0040). */
  gatewayAlerts(): Promise<GatewayAlerts>;
  appSigningKeys(): Promise<AppSigningKeyListing[]>;
  /** Null when the gateway refuses the key (not an Ed25519 public key). */
  addAppSigningKey(
    app: string,
    publicKey: string,
  ): Promise<{ readonly id: number } | null>;
  /** False when no active signing key has this id. */
  revokeAppSigningKey(id: number): Promise<boolean>;
};

/** What the gateway did with a client state (ADR 0031). */
export type ClientStateAnswer =
  | { readonly kind: "accepted" }
  /**
   * It holds this version or a newer one (`stale`), or one too far below
   * (`too_far`): `held`, kept as it was.
   */
  | {
      readonly kind: "stale" | "too_far";
      readonly held: ClientState | null;
    }
  /** The threshold is under the gateway's floor. */
  | { readonly kind: "under_floor" };

const clientStateRefusalSchema = z.union([
  z.object({
    error: z.object({
      type: z.enum(["stale_client_state", "version_step_too_large"]),
    }),
    held: clientStateSchema.nullable(),
  }),
  z.object({ error: z.object({ type: z.literal("threshold_under_floor") }) }),
]);

const recordedSchema = z.object({
  recorded: z.number().int(),
  refused: z.number().int(),
});
const createdSigningKeySchema = z.object({ id: z.number().int().positive() });

/** The gateway could not be reached, refused the admin, or answered oddly. */
export class GatewayUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "GatewayUnavailableError";
  }
}

const TIMEOUT_MS = 10_000;

export function createGatewayClient(options: {
  readonly baseUrl: string;
  readonly signer: RequestSigner;
  readonly fetch?: (request: Request) => Promise<Response>;
}): GatewayClient {
  const send = options.fetch ?? ((request: Request) => fetch(request));

  async function call(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const url = `${options.baseUrl}${path}`;
    const bytes =
      body === undefined
        ? new Uint8Array()
        : new TextEncoder().encode(JSON.stringify(body));
    const headers: Record<string, string> = options.signer.sign({
      method,
      url,
      body: bytes,
    });
    if (body !== undefined) headers["content-type"] = "application/json";
    try {
      return await send(
        new Request(url, {
          method,
          headers,
          ...(method !== "GET" && { body: bytes }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
    } catch (error) {
      throw new GatewayUnavailableError(
        error instanceof Error ? error.name : "unknown",
      );
    }
  }

  async function read<T>(response: Response, schema: z.ZodType<T>) {
    if (!response.ok) {
      throw new GatewayUnavailableError(`status ${response.status}`);
    }
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new GatewayUnavailableError("unexpected answer");
    }
    return parsed.data;
  }

  const query = (params: Record<string, string | undefined>) => {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) search.set(name, value);
    }
    const text = search.toString();
    return text === "" ? "" : `?${text}`;
  };

  return {
    async usageMonths() {
      return read(
        await call("GET", INTERNAL_API_PATHS.usageMonths),
        usageMonthsSchema,
      );
    },
    async monthUsage(month) {
      return read(
        await call(
          "GET",
          `${INTERNAL_API_PATHS.monthUsage}${query({ month })}`,
        ),
        monthUsageSchema,
      );
    },
    async usageDays(month) {
      return read(
        await call("GET", `${INTERNAL_API_PATHS.usageDays}${query({ month })}`),
        usageDaysSchema,
      );
    },
    async copyUsage({ month, ref }) {
      return read(
        await call(
          "GET",
          `${INTERNAL_API_PATHS.copyUsage}${query({ month, ref })}`,
        ),
        copyUsageListSchema,
      );
    },
    async usageSummary(month) {
      const response = await call(
        "GET",
        `${INTERNAL_API_PATHS.usageSummary}${query({ month })}`,
      );
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return response.text();
    },
    async appKeys() {
      return read(
        await call("GET", INTERNAL_API_PATHS.appKeys),
        appKeyListingsSchema,
      );
    },
    async createAppKey(app) {
      return read(
        await call("POST", INTERNAL_API_PATHS.appKeys, { app }),
        newAppKeySchema,
      );
    },
    async revokeAppKey(id) {
      const response = await call("POST", INTERNAL_API_PATHS.revokeAppKey(id));
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return true;
    },
    async setAppKeyLimits(id, limits) {
      const response = await call(
        "PUT",
        INTERNAL_API_PATHS.appKeyLimits(id),
        limits,
      );
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return true;
    },
    async priceList() {
      return read(
        await call("GET", INTERNAL_API_PATHS.priceList),
        priceListSchema,
      );
    },
    async activatePriceList(list) {
      const response = await call("POST", INTERNAL_API_PATHS.priceList, list);
      if (response.status === 409) return "conflict";
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return "activated";
    },
    async consumptionReports(after) {
      return read(
        await call(
          "GET",
          `${INTERNAL_API_PATHS.consumptionReports}${query({ after: String(after) })}`,
        ),
        consumptionReportPageSchema,
      );
    },
    async endedCalls(after) {
      return read(
        await call(
          "GET",
          `${INTERNAL_API_PATHS.endedCalls}${query({
            after: after === null ? undefined : String(after),
          })}`,
        ),
        endedCallsPageSchema,
      );
    },
    async recordConsumptionDebits(debits) {
      return read(
        await call("POST", INTERNAL_API_PATHS.consumptionDebits, { debits }),
        recordedSchema,
      );
    },
    async replaceCreditBalances(balances) {
      const response = await call(
        "POST",
        INTERNAL_API_PATHS.creditBalances,
        balances,
      );
      if (response.status === 409) return "stale";
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return "replaced";
    },
    async clientStates() {
      return read(
        await call("GET", INTERNAL_API_PATHS.clientStates),
        clientStatesSchema,
      );
    },
    async clientLiveBalances() {
      return read(
        await call("GET", INTERNAL_API_PATHS.clientLiveBalances),
        clientLiveBalancesSchema,
      );
    },
    async gatewayAlerts() {
      return read(
        await call("GET", INTERNAL_API_PATHS.gatewayAlerts),
        gatewayAlertsSchema,
      );
    },
    async sendClientState(state) {
      const response = await call(
        "POST",
        INTERNAL_API_PATHS.clientStates,
        state,
      );
      if (response.status !== 409 && response.status !== 422) {
        await read(response, z.unknown());
        return { kind: "accepted" };
      }
      const refusal = clientStateRefusalSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!refusal.success) {
        throw new GatewayUnavailableError("unexpected answer");
      }
      if (!("held" in refusal.data)) return { kind: "under_floor" };
      return {
        kind:
          refusal.data.error.type === "stale_client_state"
            ? "stale"
            : "too_far",
        held: refusal.data.held,
      };
    },
    async appSigningKeys() {
      return read(
        await call("GET", INTERNAL_API_PATHS.appSigningKeys),
        appSigningKeyListingsSchema,
      );
    },
    async addAppSigningKey(app, publicKey) {
      const response = await call("POST", INTERNAL_API_PATHS.appSigningKeys, {
        app,
        publicKey,
      });
      if (response.status === 400) return null;
      return read(response, createdSigningKeySchema);
    },
    async revokeAppSigningKey(id) {
      const response = await call(
        "POST",
        INTERNAL_API_PATHS.revokeAppSigningKey(id),
      );
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new GatewayUnavailableError(`status ${response.status}`);
      }
      return true;
    },
  };
}

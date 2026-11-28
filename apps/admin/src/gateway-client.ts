import {
  type AppKeyListing,
  appKeyListingsSchema,
  type CopyUsageList,
  copyUsageListSchema,
  INTERNAL_API_PATHS,
  type MonthUsage,
  monthUsageSchema,
  type NewAppKey,
  newAppKeySchema,
  type PriceList,
  priceListSchema,
  type RequestSigner,
  type UsageMonth,
  usageMonthsSchema,
} from "@metered/protocol";
import type { z } from "zod";

/**
 * The gateway's internal API, as the admin calls it (ADR 0015): every
 * request signed with the admin's key, every answer checked against the
 * protocol's schemas.
 */
export type GatewayClient = {
  usageMonths(): Promise<UsageMonth[]>;
  monthUsage(month: string): Promise<MonthUsage>;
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
  priceList(): Promise<PriceList>;
};

/** The gateway could not be reached, refused the admin, or answered oddly. */
export class GatewayUnavailableError extends Error {
  constructor(reason: string) {
    super(`Gateway unavailable: ${reason}`);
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
    method: "GET" | "POST",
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
          ...(method === "POST" && { body: bytes }),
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
    async priceList() {
      return read(
        await call("GET", INTERNAL_API_PATHS.priceList),
        priceListSchema,
      );
    },
  };
}

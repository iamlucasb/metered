import { z } from "zod";

// The European Central Bank's euro foreign exchange reference rates
// (ADR 0036): one small public XML file, updated each working day around
// 16:00 CET, no key, no account. It is read over https, with no redirect
// followed, a size cap and a timeout; nothing is sent but the request line.
// The file is tiny and regular, so it is scanned with bounded patterns and
// checked with Zod, never handed to an XML parser.

/** The official file of the day's reference rates. */
export const ECB_DAILY_RATES_URL =
  "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/** The file is about 1.5 KiB; nothing larger is read. */
const MAX_FILE_BYTES = 16 * 1024;
const TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The ECB's file could not be read, or did not hold what was expected. */
export class EcbUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`ECB reference rates unavailable: ${reason}`);
    this.name = "EcbUnavailableError";
  }
}

/** The dollar's reference rate of one ECB day. */
export type EcbRate = {
  /** The ECB's day the rate is the reference of, `YYYY-MM-DD`. */
  readonly rateDate: string;
  /** Integer micro-euros per dollar, as the admin stores rates. */
  readonly microEurPerUsd: number;
};

export type EcbSource = {
  /** The latest USD rate the ECB published; throws EcbUnavailableError. */
  latest(): Promise<EcbRate>;
};

/**
 * Integer micro-euros per dollar from the ECB's dollars per euro, a decimal
 * such as `1.0801`: 10^6 ÷ rate, computed in integers and rounded once, to
 * the nearest micro-euro, half up.
 */
export function microEurPerUsdOf(usdPerEur: string): number {
  const [whole = "", fraction = ""] = usdPerEur.split(".");
  const scaled = BigInt(`${whole}${fraction}`);
  const numerator = 10n ** BigInt(6 + fraction.length);
  return Number((2n * numerator + scaled) / (2n * scaled));
}

const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (day) => new Date(`${day}T00:00:00Z`).toISOString().startsWith(day),
    "not a calendar day",
  );

/**
 * Dollars per euro: a plain decimal, at most six decimals, within a range
 * the euro has never left by far (0.1 to 10 dollars), so that a garbled
 * file never makes a rate even for an instance without one.
 */
const usdPerEurSchema = z
  .string()
  .regex(/^\d{1,2}(?:\.\d{1,6})?$/)
  .refine((rate) => Number(rate) >= 0.1 && Number(rate) <= 10, "implausible");

/** Every match of a pattern, at most a few: the file is bounded. */
function matches(text: string, pattern: RegExp): RegExpExecArray[] {
  return [...text.matchAll(pattern)];
}

/** The day and the USD rate of the file, or null when it is not as expected. */
function parse(text: string): { rateDate: string; usdPerEur: string } | null {
  if (
    !text.includes("<gesmes:Envelope") ||
    !text.includes("<gesmes:subject>Reference rates</gesmes:subject>")
  ) {
    return null;
  }
  const days = matches(text, /<Cube\s+time=(['"])([^'"]{0,32})\1\s*>/g);
  const usd = matches(
    text,
    /<Cube\s+currency=(['"])USD\1\s+rate=(['"])([^'"]{0,32})\2\s*\/>/g,
  );
  if (days.length !== 1 || usd.length !== 1) return null;
  const parsed = z
    .object({ rateDate: calendarDay, usdPerEur: usdPerEurSchema })
    .safeParse({ rateDate: days[0]?.[2], usdPerEur: usd[0]?.[3] });
  return parsed.success ? parsed.data : null;
}

/** A response's body, refused past `max` bytes. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    throw new EcbUnavailableError("too large");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new EcbUnavailableError("too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export function createEcbSource(
  options: {
    readonly fetch?: (request: Request) => Promise<Response>;
    /** The ECB's file; another URL for development and tests only. */
    readonly url?: string;
    readonly timeoutMs?: number;
    readonly now?: () => number;
  } = {},
): EcbSource {
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const url = options.url ?? ECB_DAILY_RATES_URL;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const now = options.now ?? Date.now;
  return {
    async latest() {
      let response: Response;
      try {
        response = await send(
          new Request(url, {
            headers: { accept: "text/xml", "user-agent": "metered-admin" },
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          }),
        );
      } catch (error) {
        throw new EcbUnavailableError(
          error instanceof Error ? error.name : "unknown",
        );
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new EcbUnavailableError(`status ${response.status}`);
      }
      const file = parse(await readCapped(response, MAX_FILE_BYTES));
      // A day ahead of tomorrow (UTC) is not one the ECB has published.
      const tomorrow = new Date(now() + DAY_MS).toISOString().slice(0, 10);
      if (file === null || file.rateDate > tomorrow) {
        throw new EcbUnavailableError("unexpected file");
      }
      return {
        rateDate: file.rateDate,
        microEurPerUsd: microEurPerUsdOf(file.usdPerEur),
      };
    },
  };
}

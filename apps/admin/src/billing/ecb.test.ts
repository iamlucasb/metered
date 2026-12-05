import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createFakeEcb } from "../testing/fake-ecb";
import {
  createEcbSource,
  ECB_DAILY_RATES_URL,
  EcbUnavailableError,
  microEurPerUsdOf,
} from "./ecb";

// The ECB's daily reference rates as recorded (test/fixtures/ecb): no test
// reaches the network. Expected amounts are worked out by hand.

const RECORDED = readFileSync(
  new URL("../../test/fixtures/ecb/eurofxref-daily.xml", import.meta.url),
  "utf8",
);

function sourceWith(
  answer: (request: Request) => Response | Promise<Response>,
  options: { timeoutMs?: number; url?: string } = {},
) {
  const requested: Request[] = [];
  const source = createEcbSource({
    ...options,
    fetch: async (request) => {
      requested.push(request);
      return answer(request);
    },
    now: () => Date.parse("2026-12-05T06:00:00Z"),
  });
  return { source, requested };
}

/** The recorded file with its USD line replaced. */
const withUsd = (line: string) =>
  RECORDED.replace("<Cube currency='USD' rate='1.0801'/>", line);

const failureOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EcbUnavailableError);
    return (error as EcbUnavailableError).reason;
  }
  throw new Error("expected a failure");
};

describe("ECB source: the daily USD reference rate", () => {
  it("reads the official file and turns its USD rate into micro-euros per dollar, with the ECB's day", async () => {
    const { source, requested } = sourceWith(() => new Response(RECORDED));
    // 1 EUR = 1.0801 USD, so 1 USD = 1 000 000 / 1.0801 = 925 840.19…
    // micro-euros: 925 840.
    expect(await source.latest()).toEqual({
      rateDate: "2026-12-04",
      microEurPerUsd: 925_840,
    });
    expect(requested).toHaveLength(1);
    expect(requested[0]?.url).toBe(
      "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
    );
    expect(requested[0]?.url).toBe(ECB_DAILY_RATES_URL);
    expect(requested[0]?.method).toBe("GET");
    expect(requested[0]?.redirect).toBe("manual");
    // Nothing but the request line goes out: no cookie, no credential.
    expect(requested[0]?.headers.get("authorization")).toBeNull();
    expect(requested[0]?.headers.get("cookie")).toBeNull();
  });

  it("refuses a file without a USD rate, with two, or with a rate it cannot read", async () => {
    const missing = sourceWith(() => new Response(withUsd("")));
    expect(await failureOf(missing.source.latest())).toBe("unexpected file");
    const twice = sourceWith(
      () =>
        new Response(
          withUsd(
            "<Cube currency='USD' rate='1.0801'/><Cube currency='USD' rate='1.2'/>",
          ),
        ),
    );
    expect(await failureOf(twice.source.latest())).toBe("unexpected file");
    for (const rate of ["1,0801", "-1.08", "1e3", "", "1.0801x", "0.0000001"]) {
      const odd = sourceWith(
        () => new Response(withUsd(`<Cube currency='USD' rate='${rate}'/>`)),
      );
      expect(await failureOf(odd.source.latest())).toBe("unexpected file");
    }
  });

  it("refuses a rate outside the plausible range of the euro against the dollar", async () => {
    for (const rate of ["0.05", "12.5"]) {
      const odd = sourceWith(
        () => new Response(withUsd(`<Cube currency='USD' rate='${rate}'/>`)),
      );
      expect(await failureOf(odd.source.latest())).toBe("unexpected file");
    }
  });

  it("refuses a file without its day, with two days, or with a day ahead of today", async () => {
    const noDay = sourceWith(
      () =>
        new Response(RECORDED.replace("<Cube time='2026-12-04'>", "<Cube>")),
    );
    expect(await failureOf(noDay.source.latest())).toBe("unexpected file");
    const notADay = sourceWith(
      () => new Response(RECORDED.replace("2026-12-04", "2026-02-30")),
    );
    expect(await failureOf(notADay.source.latest())).toBe("unexpected file");
    const ahead = sourceWith(
      () => new Response(RECORDED.replace("2026-12-04", "2026-12-09")),
    );
    expect(await failureOf(ahead.source.latest())).toBe("unexpected file");
    const twoDays = sourceWith(
      () =>
        new Response(
          RECORDED.replace(
            "<Cube time='2026-12-04'>",
            "<Cube time='2026-12-03'><Cube time='2026-12-04'>",
          ),
        ),
    );
    expect(await failureOf(twoDays.source.latest())).toBe("unexpected file");
  });

  it("refuses an answer that is not the reference rates file", async () => {
    const html = sourceWith(
      () => new Response("<html><body>Maintenance</body></html>"),
    );
    expect(await failureOf(html.source.latest())).toBe("unexpected file");
  });

  it("refuses a status other than 200, and follows no redirect", async () => {
    const down = sourceWith(() => new Response("", { status: 503 }));
    expect(await failureOf(down.source.latest())).toBe("status 503");
    const moved = sourceWith(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "https://elsewhere.example/rates.xml" },
        }),
    );
    expect(await failureOf(moved.source.latest())).toBe("status 302");
    expect(moved.requested).toHaveLength(1);
  });

  it("refuses a file larger than the cap, declared or streamed", async () => {
    const big = `${RECORDED}${" ".repeat(64 * 1024)}`;
    const declared = sourceWith(
      () =>
        new Response(big, {
          headers: { "content-length": String(big.length) },
        }),
    );
    expect(await failureOf(declared.source.latest())).toBe("too large");
    const streamed = sourceWith(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(big));
              controller.close();
            },
          }),
        ),
    );
    expect(await failureOf(streamed.source.latest())).toBe("too large");
  });

  it("gives up after its timeout", async () => {
    const { source } = sourceWith(
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () =>
            reject(request.signal.reason),
          );
        }),
      { timeoutMs: 20 },
    );
    expect(await failureOf(source.latest())).toBe("TimeoutError");
  });

  it("reads another URL when told to: a local copy for development", async () => {
    const { source, requested } = sourceWith(() => new Response(RECORDED), {
      url: "http://127.0.0.1:4317/eurofxref-daily.xml",
    });
    await source.latest();
    expect(requested[0]?.url).toBe("http://127.0.0.1:4317/eurofxref-daily.xml");
  });
});

describe("the development copy of the ECB's file", () => {
  it("is read as the ECB's: today's day, 0.80 EUR a dollar", async () => {
    const now = Date.parse("2030-01-15T08:00:00Z");
    const source = createEcbSource({
      url: "http://127.0.0.1:4317/eurofxref-daily.xml",
      fetch: async (request) =>
        createFakeEcb({ now: () => now }).fetch(request),
      now: () => now,
    });
    expect(await source.latest()).toEqual({
      rateDate: "2030-01-15",
      microEurPerUsd: 800_000,
    });
  });
});

describe("micro-euros per dollar from the ECB's dollars per euro", () => {
  it("divides in integers and rounds to the nearest micro-euro, half up", () => {
    expect(microEurPerUsdOf("1.0801")).toBe(925_840); // 925 840.19…
    expect(microEurPerUsdOf("1.6")).toBe(625_000); // exact
    expect(microEurPerUsdOf("1.5")).toBe(666_667); // 666 666.66…
    expect(microEurPerUsdOf("5.12")).toBe(195_313); // 195 312.5, half up
    expect(microEurPerUsdOf("3")).toBe(333_333); // 333 333.33…
  });
});

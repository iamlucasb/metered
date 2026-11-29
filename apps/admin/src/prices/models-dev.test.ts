import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CatalogUnavailableError,
  createModelsDevSource,
  type ModelsDevSource,
} from "./models-dev";

// The catalog as recorded (test/fixtures/models-dev): no test reaches the
// network. Expected prices are integer micro-dollars per million tokens,
// worked out by hand from the recorded files and the providers' pages.

const COMMIT = "fabb3f5de3d6505ada8e3b0ca95e820aa8544201";
const RAW = "https://raw.githubusercontent.com/anomalyco/models.dev";

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../test/fixtures/models-dev/${name}.toml`, import.meta.url),
    "utf8",
  );
}

const FILES: Record<string, string> = {
  [`${RAW}/${COMMIT}/providers/openai/models/gpt-6-luna.toml`]:
    fixture("openai--gpt-6-luna"),
  [`${RAW}/${COMMIT}/providers/google-vertex/models/gemini-3.8-flash.toml`]:
    fixture("google-vertex--gemini-3.8-flash"),
  [`${RAW}/${COMMIT}/providers/mistral/models/mistral-embed.toml`]: fixture(
    "mistral--mistral-embed",
  ),
  [`${RAW}/${COMMIT}/providers/mistral/models/mistral-ocr-4-1.toml`]: fixture(
    "mistral--mistral-ocr-4-1",
  ),
};

function sourceWith(
  answer: (request: Request) => Response | Promise<Response>,
  options: { timeoutMs?: number } = {},
): { source: ModelsDevSource; requested: Request[] } {
  const requested: Request[] = [];
  const source = createModelsDevSource({
    ...options,
    fetch: async (request) => {
      requested.push(request);
      return answer(request);
    },
  });
  return { source, requested };
}

const recorded = () =>
  sourceWith((request) => {
    const body = FILES[request.url];
    return body === undefined
      ? new Response("404: Not Found", { status: 404 })
      : new Response(body);
  });

describe("models.dev source: prices at a pinned commit", () => {
  it("reads a model's file at the commit, and resolves its prices for the global route", async () => {
    const { source, requested } = recorded();
    const price = await source.price(COMMIT, "openai", "gpt-6-luna", {
      region: "global",
      day: "2026-11-28",
    });
    expect(requested.map((request) => request.url)).toEqual([
      `${RAW}/${COMMIT}/providers/openai/models/gpt-6-luna.toml`,
    ]);
    expect(Object.fromEntries(price?.fields ?? [])).toEqual({
      input: 100_000,
      cachedInput: 10_000,
      cacheWrite: 125_000,
      output: 500_000,
      "tiers.272000.input": 200_000,
      "tiers.272000.cachedInput": 20_000,
      "tiers.272000.cacheWrite": 250_000,
      "tiers.272000.output": 750_000,
    });
    expect(price?.upcoming).toEqual([]);
  });

  it("applies the regional multiplier of a route outside global", async () => {
    const { source } = recorded();
    const price = await source.price(COMMIT, "openai", "gpt-6-luna", {
      region: "eu",
      day: "2026-11-28",
    });
    expect(Object.fromEntries(price?.fields ?? [])).toEqual({
      input: 110_000,
      cachedInput: 11_000,
      cacheWrite: 137_500,
      output: 550_000,
      "tiers.272000.input": 220_000,
      "tiers.272000.cachedInput": 22_000,
      "tiers.272000.cacheWrite": 275_000,
      "tiers.272000.output": 825_000,
    });
  });

  it("names what it could not resolve or does not price, rather than guess", async () => {
    const { source } = recorded();
    const price = await source.price(COMMIT, "openai", "gpt-6-luna", {
      region: null,
      day: "2026-11-28",
    });
    expect(price?.fields.get("input")).toBe(100_000);
    expect(price?.notes).toEqual([
      "Écriture en cache tarifée par durée : celle de 30m est retenue.",
      "Le prix varie selon la région d'appel, que la grille n'indique pas pour ce modèle : le prix hors région est retenu. Pour celui de votre région, importez le modèle sous la forme fournisseur/modèle@région, par exemple @eu.",
      "Recherche web facturée à part : la passerelle ne la mesure pas.",
    ]);
  });

  it("resolves the Vertex AI eu route, and announces a dated price change", async () => {
    const { source } = recorded();
    const price = await source.price(COMMIT, "gemini", "gemini-3.8-flash", {
      region: "eu",
      day: "2026-11-28",
    });
    // The official page: $0.825 / $0.0825 / $4.125 off the global route,
    // twice that from 2027-01-01.
    expect(Object.fromEntries(price?.fields ?? [])).toEqual({
      input: 825_000,
      cachedInput: 82_500,
      output: 4_125_000,
    });
    expect(
      price?.upcoming.map((change) => ({
        effectiveOn: change.effectiveOn,
        fields: Object.fromEntries(change.fields),
      })),
    ).toEqual([
      {
        effectiveOn: "2027-01-01",
        fields: { input: 1_650_000, cachedInput: 165_000, output: 8_250_000 },
      },
    ]);
    expect(price?.notes).toEqual([
      "Stockage du cache facturé à l'heure : la passerelle ne le mesure pas.",
      "Recherche web facturée à part : la passerelle ne la mesure pas.",
    ]);
  });

  it("prices with the dated change once it is in force", async () => {
    const { source } = recorded();
    const price = await source.price(COMMIT, "gemini", "gemini-3.8-flash", {
      region: "global",
      day: "2027-01-01",
    });
    expect(Object.fromEntries(price?.fields ?? [])).toEqual({
      input: 1_500_000,
      cachedInput: 150_000,
      output: 7_500_000,
    });
    expect(price?.upcoming).toEqual([]);
  });

  it("has no price for a model the catalog lists without a cost", async () => {
    const { source } = recorded();
    const price = await source.price(COMMIT, "mistral", "mistral-ocr-4-1", {
      region: null,
      day: "2026-11-28",
    });
    expect(price?.fields.size).toBe(0);
    expect(price?.notes).toEqual(["Le catalogue ne donne aucun prix."]);
  });

  it("answers null for a model the catalog does not hold", async () => {
    const { source } = recorded();
    expect(
      await source.price(COMMIT, "openai", "unknown-model", {
        region: null,
        day: "2026-11-28",
      }),
    ).toBeNull();
  });

  it("reads only full commit hashes and plain model ids, before any request", async () => {
    const { source, requested } = recorded();
    const at = { region: null, day: "2026-11-28" };
    await expect(
      source.price("dev", "openai", "gpt-6-luna", at),
    ).rejects.toThrow("commit");
    await expect(
      source.price(COMMIT.slice(0, 7), "openai", "gpt-6-luna", at),
    ).rejects.toThrow("commit");
    await expect(source.price(COMMIT, "openai", "..", at)).rejects.toThrow(
      "model",
    );
    expect(requested).toEqual([]);
  });
});

describe("models.dev source: what it refuses to read", () => {
  const at = { region: "global", day: "2026-11-28" };

  async function reasonOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof CatalogUnavailableError) return error.reason;
      throw error;
    }
    throw new Error("no error");
  }

  it("refuses a file larger than its cap", async () => {
    const { source } = sourceWith(
      () => new Response(`# ${"x".repeat(300 * 1024)}\nschema = 2\n`),
    );
    expect(
      await reasonOf(source.price(COMMIT, "openai", "gpt-6-luna", at)),
    ).toBe("too large");
  });

  it("refuses a redirect, wherever it points", async () => {
    const { source } = sourceWith(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.example/" },
        }),
    );
    expect(
      await reasonOf(source.price(COMMIT, "openai", "gpt-6-luna", at)),
    ).toBe("status 302");
  });

  it("refuses a file that is not TOML", async () => {
    const { source } = sourceWith(() => new Response("price = = 1"));
    expect(
      await reasonOf(source.price(COMMIT, "openai", "gpt-6-luna", at)),
    ).toBe("not TOML");
  });

  it("refuses a cost it does not understand, rather than misprice", async () => {
    const { source } = sourceWith(
      () => new Response('schema = 2\n[cost.text.input]\nprice = "free"\n'),
    );
    expect(
      await reasonOf(source.price(COMMIT, "openai", "gpt-6-luna", at)),
    ).toBe("unexpected cost");
  });

  it("gives up after its timeout", async () => {
    const { source } = sourceWith(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener("abort", () =>
            reject(request.signal.reason),
          );
        }),
      { timeoutMs: 20 },
    );
    expect(
      await reasonOf(source.price(COMMIT, "openai", "gpt-6-luna", at)),
    ).toBe("TimeoutError");
  });
});

describe("models.dev source: latest commit", () => {
  it("reads the head commit of the catalog's branch from GitHub's API", async () => {
    const { source, requested } = sourceWith(() => new Response(COMMIT));
    expect(await source.latestCommit()).toBe(COMMIT);
    expect(requested[0]?.url).toBe(
      "https://api.github.com/repos/anomalyco/models.dev/commits/dev",
    );
    expect(requested[0]?.headers.get("accept")).toBe(
      "application/vnd.github.sha",
    );
  });

  it("says when GitHub's limit for anonymous calls is reached", async () => {
    const { source } = sourceWith(
      () => new Response("rate limit exceeded", { status: 403 }),
    );
    await expect(source.latestCommit()).rejects.toMatchObject({
      reason: "rate limited",
    });
  });

  it("refuses an answer that is not a commit hash", async () => {
    const { source } = sourceWith(() => new Response("<html>"));
    await expect(source.latestCommit()).rejects.toMatchObject({
      reason: "unexpected answer",
    });
  });
});

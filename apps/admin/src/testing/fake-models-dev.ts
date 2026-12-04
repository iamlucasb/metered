import { readFileSync } from "node:fs";
import { type PriceList, priceListSchema } from "@iamlucasb/metered-protocol";

// Test and development support: models.dev as GitHub serves it, in memory.
// Raw model files at any commit (`…/<commit>/providers/<provider>/models/<model>.toml`)
// and the head commit of the catalog's branch, whatever the host: tests
// inject `fetch`, `bun run dev` serves it on localhost. No network.

/** The commit the recorded files were read at. */
export const RECORDED_COMMIT = "fabb3f5de3d6505ada8e3b0ca95e820aa8544201";

/** The recorded model files (test/fixtures/models-dev), by catalog path. */
export function recordedCatalogFiles(): Record<string, string> {
  const read = (name: string) =>
    readFileSync(
      new URL(`../../test/fixtures/models-dev/${name}.toml`, import.meta.url),
      "utf8",
    );
  return {
    "openai/models/gpt-6-luna": read("openai--gpt-6-luna"),
    "google-vertex/models/gemini-3.8-flash": read(
      "google-vertex--gemini-3.8-flash",
    ),
    "mistral/models/mistral-embed": read("mistral--mistral-embed"),
    "mistral/models/mistral-ocr-4-1": read("mistral--mistral-ocr-4-1"),
  };
}

/**
 * An active list of the recorded models, with prices close to the
 * catalog's so that each difference is one the tests chose: the global
 * route's prices for Gemini on the `eu` route, no tiers nor cache write for
 * GPT-6 Luna, OCR by the page.
 */
export const LIST_OF_RECORDED_MODELS: PriceList = priceListSchema.parse({
  version: "operator-7",
  currency: "USD",
  models: [
    {
      provider: "openai",
      model: "gpt-6-luna",
      toConfirm: false,
      source: "https://provider.example/openai-pricing",
      checkedOn: "2026-10-01",
      region: "global",
      perMillionTokens: { input: 0.1, cachedInput: 0.01, output: 0.5 },
    },
    {
      provider: "gemini",
      model: "gemini-3.8-flash",
      toConfirm: false,
      source: "https://provider.example/vertex-pricing",
      checkedOn: "2026-10-01",
      region: "eu",
      perMillionTokens: { input: 0.75, cachedInput: 0.075, output: 3.75 },
    },
    {
      provider: "mistral",
      model: "mistral-ocr-4-1",
      toConfirm: true,
      source: "https://provider.example/mistral-pricing",
      checkedOn: "2026-10-01",
      perUnit: { unit: "page", price: 0.004 },
    },
  ],
});

export type FakeModelsDev = {
  readonly fetch: (request: Request) => Promise<Response>;
  /** Model files by catalog path, such as `openai/models/gpt-6-luna`. */
  readonly files: Record<string, string>;
  /** The head commit of the catalog's branch. */
  head: string;
  /** Answers every request with this status instead, while set. */
  failWith: number | null;
};

export function createFakeModelsDev(
  files: Record<string, string>,
  head: string = RECORDED_COMMIT,
): FakeModelsDev {
  const fake: FakeModelsDev = {
    files,
    head,
    failWith: null,
    fetch: async (request) => {
      if (fake.failWith !== null) {
        return new Response("unavailable", { status: fake.failWith });
      }
      const path = new URL(request.url).pathname;
      if (path.endsWith("/repos/anomalyco/models.dev/commits/dev")) {
        return new Response(fake.head);
      }
      const file =
        /\/anomalyco\/models\.dev\/[0-9a-f]{40}\/providers\/(.+)\.toml$/.exec(
          path,
        )?.[1];
      const body = file === undefined ? undefined : fake.files[file];
      return body === undefined
        ? new Response("404: Not Found", { status: 404 })
        : new Response(body);
    },
  };
  return fake;
}

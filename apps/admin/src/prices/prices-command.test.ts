import { describe, expect, it } from "vitest";
import { CatalogUnavailableError } from "./models-dev";
import type { AddedModel, PriceBook, PriceDraft } from "./price-book";
import { runPricesImport } from "./prices-command";

const COMMIT = "fabb3f5de3d6505ada8e3b0ca95e820aa8544201";

const DRAFT: PriceDraft = {
  id: 3,
  createdAt: "2026-11-28T09:00:00.000Z",
  commit: COMMIT,
  baseVersion: "operator-7",
  status: "draft",
  approvedVersion: null,
  list: { currency: "USD", models: [] },
  entries: [
    {
      provider: "gemini",
      model: "gemini-3.8-flash",
      region: "eu",
      status: "changed",
      catalog: "found",
      incomplete: false,
      missing: [],
      notes: [
        "Recherche web facturée à part : la passerelle ne la mesure pas.",
      ],
      upcoming: [{ effectiveOn: "2027-01-01", fields: { input: 1_650_000 } }],
      fields: [
        {
          field: "input",
          kind: "changed",
          active: 750_000,
          catalog: 825_000,
          own: null,
          proposed: 825_000,
        },
        {
          field: "output",
          kind: "same",
          active: 4_125_000,
          catalog: 4_125_000,
          own: null,
          proposed: 4_125_000,
        },
      ],
    },
    {
      provider: "mistral",
      model: "mistral-ocr-4-1",
      region: null,
      status: "unchanged",
      catalog: "found",
      incomplete: false,
      missing: [],
      notes: [],
      upcoming: [],
      fields: [
        {
          field: "page",
          kind: "missing",
          active: 4_000,
          catalog: null,
          own: null,
          proposed: 4_000,
        },
      ],
    },
  ],
};

function bookThat(answer: () => Promise<PriceDraft>): {
  book: Pick<PriceBook, "importDraft">;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  return {
    calls,
    book: {
      importDraft: async (request, actor) => {
        calls.push({ ...request, actor });
        return answer();
      },
    },
  };
}

describe("prices:import", () => {
  it("drafts from the pinned commit as the console, and prints the diff", async () => {
    const { book, calls } = bookThat(async () => DRAFT);
    const result = await runPricesImport(
      ["--commit", COMMIT, "--add", "mistral/mistral-embed@eu"],
      book,
    );
    expect(calls).toEqual([
      {
        commit: COMMIT,
        added: [
          { provider: "mistral", model: "mistral-embed", region: "eu" },
        ] satisfies AddedModel[],
        actor: "console",
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(
      [
        `Draft 3, against the active list operator-7, from models.dev at ${COMMIT}:`,
        "gemini gemini-3.8-flash (eu): changed",
        "  input: changed, 0.75 -> 0.825",
        "  from 2027-01-01: input 1.65",
        "  note: Recherche web facturée à part : la passerelle ne la mesure pas.",
        "mistral mistral-ocr-4-1: unchanged",
        "  page: missing from the catalog, 0.004 kept",
        "",
        "Nothing is applied: approve the draft in the admin, « Grille de prix ».",
      ].join("\n"),
    );
  });

  it("needs a full commit hash", async () => {
    const { book, calls } = bookThat(async () => DRAFT);
    for (const args of [[], ["--commit", "dev"], ["--commit", "fabb3f5"]]) {
      const result = await runPricesImport(args, book);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("--commit <40 hexadecimal digits>");
    }
    expect(calls).toEqual([]);
  });

  it("refuses an added model that is not provider/model[@region]", async () => {
    const { book, calls } = bookThat(async () => DRAFT);
    const result = await runPricesImport(
      ["--commit", COMMIT, "--add", "anthropic/some-model"],
      book,
    );
    expect(result.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("says when the catalog cannot be read, and drafts nothing", async () => {
    const { book } = bookThat(async () => {
      throw new CatalogUnavailableError("status 503");
    });
    const result = await runPricesImport(["--commit", COMMIT], book);
    expect(result).toEqual({
      exitCode: 1,
      output: "models.dev could not be read (status 503): nothing was drafted.",
    });
  });
});

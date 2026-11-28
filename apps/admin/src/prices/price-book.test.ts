import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  generateRequestSigningKeys,
  type PriceList,
  priceListSchema,
  readRequestSigner,
} from "@metered/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import type { Mailer, OutgoingMail } from "../billing/mailer";
import { createGatewayClient } from "../gateway-client";
import { createFakeGateway, type FakeGateway } from "../testing/fake-gateway";
import { createModelsDevSource } from "./models-dev";
import { createPriceBook, type DraftEntry, type PriceBook } from "./price-book";

// The active list holds public model ids with prices close to the
// catalog's, so that each difference below is one the test chose. The
// catalog is the recorded one (test/fixtures/models-dev).

const COMMIT = "fabb3f5de3d6505ada8e3b0ca95e820aa8544201";
const LATER_COMMIT = "1111111111111111111111111111111111111111";
const RAW = "https://raw.githubusercontent.com/anomalyco/models.dev";
const TODAY = Date.UTC(2026, 10, 28, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../test/fixtures/models-dev/${name}.toml`, import.meta.url),
    "utf8",
  );
}

const CATALOG: Record<string, string> = {
  "openai/models/gpt-6-luna": fixture("openai--gpt-6-luna"),
  "google-vertex/models/gemini-3.8-flash": fixture(
    "google-vertex--gemini-3.8-flash",
  ),
  "mistral/models/mistral-embed": fixture("mistral--mistral-embed"),
  "mistral/models/mistral-ocr-4-1": fixture("mistral--mistral-ocr-4-1"),
};

const ACTIVE: PriceList = priceListSchema.parse({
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

let db: Database;
let auditLog: AuditLog;
let gateway: FakeGateway;
let book: PriceBook;
let now: number;
let catalogHead: string;
let catalogDown: number | null;
let mails: OutgoingMail[];

function setUp(options: { mailer: boolean } = { mailer: true }) {
  const keys = generateRequestSigningKeys();
  gateway = createFakeGateway(keys.publicKey);
  gateway.priceLists.push(ACTIVE);
  const mailer: Mailer = {
    operatorEmail: "operator@operator.example",
    description: "test",
    send: async (mail) => {
      mails.push(mail);
    },
  };
  book = createPriceBook({
    db,
    auditLog,
    gateway: createGatewayClient({
      baseUrl: "http://gateway.example:8081",
      signer: readRequestSigner(keys.privateKey),
      fetch: gateway.fetch,
    }),
    catalog: createModelsDevSource({
      fetch: async (request) => {
        if (catalogDown !== null) {
          return new Response("down", { status: catalogDown });
        }
        if (request.url.startsWith("https://api.github.com/")) {
          return new Response(catalogHead);
        }
        const path = /\/[0-9a-f]{40}\/providers\/(.+)\.toml$/.exec(
          request.url,
        )?.[1];
        const body =
          path === undefined || !request.url.startsWith(RAW)
            ? undefined
            : CATALOG[path];
        return body === undefined
          ? new Response("404: Not Found", { status: 404 })
          : new Response(body);
      },
    }),
    mailer: options.mailer ? mailer : null,
    now: () => now,
  });
}

beforeEach(() => {
  db = openAdminDatabase(":memory:");
  now = TODAY;
  auditLog = createAuditLog(db, () => now);
  catalogHead = COMMIT;
  catalogDown = null;
  mails = [];
  setUp();
});

afterEach(() => {
  db.close();
});

const entryOf = (entries: readonly DraftEntry[], model: string) => {
  const entry = entries.find((candidate) => candidate.model === model);
  if (entry === undefined) throw new Error(`no entry for ${model}`);
  return entry;
};

/** The fields that are not the same, as `field: kind active→proposed`. */
const differences = (entry: DraftEntry) =>
  entry.fields
    .filter((field) => field.kind !== "same")
    .map(
      (field) =>
        `${field.field}: ${field.kind} ${field.active ?? "-"}→${field.proposed ?? "-"}`,
    );

const OPERATOR_PRICE = {
  source: "https://provider.example/mistral-pricing",
  checkedOn: "2026-11-27",
  note: "Read on the official page.",
};

describe("price book: drafts from models.dev", () => {
  it("drafts the active list with the catalog's prices at a pinned commit, field by field", async () => {
    const draft = await book.importDraft({ commit: COMMIT, added: [] });
    expect(draft.baseVersion).toBe("operator-7");
    expect(draft.commit).toBe(COMMIT);

    const luna = entryOf(draft.entries, "gpt-6-luna");
    expect(luna.status).toBe("changed");
    expect(differences(luna)).toEqual([
      "cacheWrite: added -→125000",
      "tiers.272000.input: added -→200000",
      "tiers.272000.cachedInput: added -→20000",
      "tiers.272000.cacheWrite: added -→250000",
      "tiers.272000.output: added -→750000",
    ]);

    const flash = entryOf(draft.entries, "gemini-3.8-flash");
    expect(differences(flash)).toEqual([
      "input: changed 750000→825000",
      "cachedInput: changed 75000→82500",
      "output: changed 3750000→4125000",
    ]);
    expect(flash.upcoming).toEqual([
      {
        effectiveOn: "2027-01-01",
        fields: { input: 1_650_000, cachedInput: 165_000, output: 8_250_000 },
      },
    ]);

    const ocr = entryOf(draft.entries, "mistral-ocr-4-1");
    expect(ocr.status).toBe("unchanged");
    expect(differences(ocr)).toEqual(["page: missing 4000→4000"]);
    expect(ocr.notes).toEqual(["Le catalogue ne donne aucun prix."]);
  });

  it("never changes the active list by importing", async () => {
    await book.importDraft({ commit: COMMIT, added: [] });
    expect(gateway.priceLists.at(-1)).toEqual(ACTIVE);
  });

  it("marks a price taken from the catalog to confirm, and keeps the official page as its source", async () => {
    const draft = await book.importDraft({ commit: COMMIT, added: [] });
    const flash = draft.list.models.find((m) => m.model === "gemini-3.8-flash");
    expect(flash).toMatchObject({
      toConfirm: true,
      source: "https://provider.example/vertex-pricing",
      checkedOn: "2026-10-01",
      region: "eu",
      perMillionTokens: { input: 0.825, cachedInput: 0.0825, output: 4.125 },
    });
  });

  it("keeps the operator's own price over the catalog's, on every import", async () => {
    book.setOverride({
      provider: "gemini",
      model: "gemini-3.8-flash",
      field: "input",
      microUsd: 800_000,
      source: "https://provider.example/vertex-pricing",
      checkedOn: "2026-11-27",
      note: "Contract price.",
    });
    for (const commit of [COMMIT, COMMIT]) {
      const draft = await book.importDraft({ commit, added: [] });
      const input = entryOf(draft.entries, "gemini-3.8-flash").fields.find(
        (field) => field.field === "input",
      );
      expect(input).toEqual({
        field: "input",
        kind: "changed",
        active: 750_000,
        catalog: 825_000,
        override: 800_000,
        proposed: 800_000,
      });
    }
  });

  it("adds a model the operator selects, priced from the catalog for its region", async () => {
    const draft = await book.importDraft({
      commit: COMMIT,
      added: [{ provider: "mistral", model: "mistral-embed", region: "eu" }],
    });
    const embed = entryOf(draft.entries, "mistral-embed");
    expect(embed.status).toBe("new");
    expect(differences(embed)).toEqual([
      "input: added -→100000",
      "cachedInput: added -→10000",
      "output: added -→0",
    ]);
    expect(
      draft.list.models.find((m) => m.model === "mistral-embed"),
    ).toMatchObject({ toConfirm: true, region: "eu" });
  });

  it("enters a model priced only by the operator, such as OCR per page", async () => {
    book.setOverride({
      provider: "mistral",
      model: "mistral-ocr-5",
      field: "page",
      microUsd: 5_000,
      ...OPERATOR_PRICE,
    });
    const draft = await book.draftFromOverrides();
    expect(draft.commit).toBeNull();
    expect(draft.list.models.find((m) => m.model === "mistral-ocr-5")).toEqual({
      provider: "mistral",
      model: "mistral-ocr-5",
      toConfirm: false,
      source: OPERATOR_PRICE.source,
      checkedOn: OPERATOR_PRICE.checkedOn,
      perUnit: { unit: "page", price: 0.005 },
    });
  });

  it("leaves out a model whose prices do not make a price, and says why", async () => {
    book.setOverride({
      provider: "openai",
      model: "half-priced-model",
      field: "input",
      microUsd: 1_000_000,
      ...OPERATOR_PRICE,
    });
    const draft = await book.draftFromOverrides();
    expect(entryOf(draft.entries, "half-priced-model").incomplete).toBe(true);
    expect(draft.list.models.some((m) => m.model === "half-priced-model")).toBe(
      false,
    );
  });

  it("fails whole when the catalog cannot be read, and drafts nothing", async () => {
    catalogDown = 503;
    await expect(
      book.importDraft({ commit: COMMIT, added: [] }),
    ).rejects.toMatchObject({ reason: "status 503" });
    expect(book.drafts()).toEqual([]);
  });
});

describe("price book: approval", () => {
  it("activates the draft as a new version on the gateway, and journals it", async () => {
    const draft = await book.importDraft({ commit: COMMIT, added: [] });
    const outcome = await book.approve(draft.id);
    expect(outcome).toEqual({ kind: "approved", version: "2026-11-28.1" });
    const active = gateway.priceLists.at(-1);
    expect(active?.version).toBe("2026-11-28.1");
    expect(active?.importedFrom).toEqual({
      catalog: "models.dev",
      commit: COMMIT,
    });
    expect(active?.models).toEqual(draft.list.models);
    expect(book.draft(draft.id)?.status).toBe("approved");
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "price_list.approved",
      details: {
        draftId: draft.id,
        version: "2026-11-28.1",
        baseVersion: "operator-7",
        commit: COMMIT,
      },
    });
  });

  it("numbers the versions of one day in order", async () => {
    const first = await book.importDraft({ commit: COMMIT, added: [] });
    await book.approve(first.id);
    book.setOverride({
      provider: "mistral",
      model: "mistral-ocr-4-1",
      field: "page",
      microUsd: 5_000,
      ...OPERATOR_PRICE,
    });
    const second = await book.draftFromOverrides();
    expect(await book.approve(second.id)).toEqual({
      kind: "approved",
      version: "2026-11-28.2",
    });
  });

  it("refuses a draft made against a list no longer active", async () => {
    const draft = await book.importDraft({ commit: COMMIT, added: [] });
    gateway.priceLists.push({ ...ACTIVE, version: "operator-8" });
    expect(await book.approve(draft.id)).toEqual({ kind: "stale" });
    expect(gateway.priceLists.at(-1)?.version).toBe("operator-8");
  });

  it("approves a draft once, and never a discarded one", async () => {
    const draft = await book.importDraft({ commit: COMMIT, added: [] });
    await book.approve(draft.id);
    expect(await book.approve(draft.id)).toEqual({ kind: "not_open" });
    const other = await book.importDraft({ commit: COMMIT, added: [] });
    book.discard(other.id);
    expect(await book.approve(other.id)).toEqual({ kind: "not_open" });
  });
});

describe("price book: the operator's own prices", () => {
  it("keeps one price per model and field, with its source, day and note, journaled", () => {
    book.setOverride({
      provider: "mistral",
      model: "mistral-ocr-4-1",
      field: "page",
      microUsd: 4_000,
      ...OPERATOR_PRICE,
    });
    book.setOverride({
      provider: "mistral",
      model: "mistral-ocr-4-1",
      field: "page",
      microUsd: 5_000,
      ...OPERATOR_PRICE,
    });
    expect(book.overrides()).toEqual([
      expect.objectContaining({
        provider: "mistral",
        model: "mistral-ocr-4-1",
        field: "page",
        microUsd: 5_000,
        ...OPERATOR_PRICE,
      }),
    ]);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "price_override.set",
      details: { provider: "mistral", model: "mistral-ocr-4-1", field: "page" },
    });
  });

  it("removes one, journaled", () => {
    book.setOverride({
      provider: "mistral",
      model: "mistral-ocr-4-1",
      field: "page",
      microUsd: 4_000,
      ...OPERATOR_PRICE,
    });
    const [override] = book.overrides();
    expect(book.removeOverride(override?.id ?? 0)).toBe(true);
    expect(book.overrides()).toEqual([]);
    expect(auditLog.entries({ limit: 1 })[0]?.action).toBe(
      "price_override.removed",
    );
  });

  it.each([
    { field: "inptu" },
    { source: "http://provider.example/pricing" },
    { checkedOn: "2026-02-30" },
    { model: "../model" },
    { microUsd: -1 },
  ])("refuses %j", (wrong) => {
    expect(() =>
      book.setOverride({
        provider: "openai",
        model: "gpt-6-luna",
        field: "input",
        microUsd: 1,
        ...OPERATOR_PRICE,
        ...wrong,
      }),
    ).toThrow();
    expect(book.overrides()).toEqual([]);
  });
});

describe("price book: drift check", () => {
  it("raises the active prices that differ from the catalog's latest commit, but not the operator's own", async () => {
    book.setOverride({
      provider: "openai",
      model: "gpt-6-luna",
      field: "cacheWrite",
      microUsd: 125_000,
      ...OPERATOR_PRICE,
    });
    const check = await book.checkDrift();
    expect(check.outcome).toBe("ok");
    expect(check.commit).toBe(COMMIT);
    expect(check.activeVersion).toBe("operator-7");
    expect(
      check.findings
        .filter((finding) => finding.kind === "differs")
        .map((f) => `${f.model} ${f.field} ${f.active ?? "-"}→${f.catalog}`),
    ).toEqual([
      "gpt-6-luna tiers.272000.input -→200000",
      "gpt-6-luna tiers.272000.cachedInput -→20000",
      "gpt-6-luna tiers.272000.cacheWrite -→250000",
      "gpt-6-luna tiers.272000.output -→750000",
      "gemini-3.8-flash input 750000→825000",
      "gemini-3.8-flash cachedInput 75000→82500",
      "gemini-3.8-flash output 3750000→4125000",
    ]);
    expect(gateway.priceLists.at(-1)).toEqual(ACTIVE);
  });

  it("warns of a price change the catalog announces with its date", async () => {
    const check = await book.checkDrift();
    expect(
      check.findings
        .filter((finding) => finding.kind === "upcoming")
        .map((f) => `${f.model} ${f.field} ${f.effectiveOn} ${f.catalog}`),
    ).toEqual([
      "gemini-3.8-flash input 2027-01-01 1650000",
      "gemini-3.8-flash cachedInput 2027-01-01 165000",
      "gemini-3.8-flash output 2027-01-01 8250000",
    ]);
  });

  it("records a check it could not make, such as GitHub's limit, and changes nothing", async () => {
    catalogDown = 403;
    const check = await book.checkDrift();
    expect(check).toMatchObject({
      outcome: "failed",
      reason: "rate limited",
      findings: [],
    });
    expect(book.lastCheck()).toEqual(check);
    expect(gateway.priceLists.at(-1)).toEqual(ACTIVE);
  });

  it("mails the operator when the differences change, not every day", async () => {
    await book.checkDrift();
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toBe("operator@operator.example");
    expect(mails[0]?.subject).toBe(
      "Grille de prix : 8 écart(s) avec models.dev",
    );
    now += DAY;
    await book.checkDrift();
    expect(mails).toHaveLength(1);
    catalogHead = LATER_COMMIT;
    CATALOG["mistral/models/mistral-ocr-4-1"] =
      "schema = 2\n[cost.text.input]\nprice = 1\n[cost.text.output]\nprice = 1\n";
    now += DAY;
    await book.checkDrift();
    expect(mails).toHaveLength(2);
    CATALOG["mistral/models/mistral-ocr-4-1"] = fixture(
      "mistral--mistral-ocr-4-1",
    );
  });

  it("runs once a day", async () => {
    expect(await book.checkDriftIfDue()).not.toBeNull();
    now += DAY - 60_000;
    expect(await book.checkDriftIfDue()).toBeNull();
    now += 60_000;
    expect(await book.checkDriftIfDue()).not.toBeNull();
  });
});

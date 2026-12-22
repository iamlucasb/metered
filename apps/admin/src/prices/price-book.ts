import type { Database } from "bun:sqlite";
import {
  commitSchema,
  type ModelPrice,
  PROVIDERS,
  type PriceList,
  type Provider,
  priceListSchema,
  providerLocationSchema,
} from "@iamlucasb/metered-protocol";
import { z } from "zod";
import { migrate } from "../admin-database";
import type { AuditActor, AuditLog } from "../audit-log";
import type { Mailer } from "../billing/mailer";
import type { GatewayClient } from "../gateway-client";
import { formatCountOf, formatDay } from "../web/format";
import { PROVIDER_LABELS } from "../web/usage-totals";
import {
  type CatalogPrice,
  CatalogUnavailableError,
  type ModelsDevSource,
} from "./models-dev";
import {
  missingPrices,
  PRICE_FIELD,
  type PriceField,
  type PriceFields,
  priceFieldLabel,
  priceFieldsOf,
  pricePartsOf,
} from "./price-fields";

// The admin's side of the price list (ADR 0028): the operator's own prices,
// drafts drafted from models.dev at a pinned commit and approved by the
// operator into a new version on the gateway, and a daily check of the
// active list against the catalog's latest commit, which only alerts.

/** A price the operator set himself: it wins over any import. */
export type OwnPrice = {
  readonly id: number;
  readonly provider: Provider;
  readonly model: string;
  readonly field: PriceField;
  /** Integer micro-dollars, per million tokens or per page. */
  readonly microUsd: number;
  /** The official page the operator read it from. */
  readonly source: string;
  readonly checkedOn: string;
  readonly note: string;
  readonly setAt: string;
};

export type OwnPriceInput = Omit<OwnPrice, "id" | "setAt">;

/** One price field of a draft entry, against the active list. */
export type FieldChange = {
  readonly field: PriceField;
  /**
   * `added`: not in the active list; `changed`: another value;
   * `missing`: the catalog has no value, the active one is kept;
   * `same`: unchanged.
   */
  readonly kind: "added" | "changed" | "missing" | "same";
  readonly active: number | null;
  /** Null when the catalog has none, or was not read. */
  readonly catalog: number | null;
  readonly own: number | null;
  /** What the draft holds. */
  readonly proposed: number | null;
};

export type DraftEntry = {
  readonly provider: Provider;
  readonly model: string;
  readonly region: string | null;
  readonly status: "new" | "changed" | "unchanged";
  /** `absent`: the catalog has no file for the model; `not_read`: no import. */
  readonly catalog: "found" | "absent" | "not_read";
  readonly fields: readonly FieldChange[];
  readonly notes: readonly string[];
  readonly upcoming: readonly {
    readonly effectiveOn: string;
    readonly fields: Readonly<Record<PriceField, number>>;
  }[];
  /** Its prices do not make an entry (no input or output): left out. */
  readonly incomplete: boolean;
  /** What an incomplete entry lacks, in French; empty otherwise. */
  readonly missing: readonly string[];
};

/** An entry as the draft keeps it: what it lacks is derived when read. */
type StoredDraftEntry = Omit<DraftEntry, "missing">;

export type DraftStatus = "draft" | "approved" | "discarded";

export type PriceDraft = {
  readonly id: number;
  readonly createdAt: string;
  /** The catalog commit read; null for a draft of the operator's prices only. */
  readonly commit: string | null;
  /** The version active on the gateway when the draft was made. */
  readonly baseVersion: string;
  readonly status: DraftStatus;
  readonly approvedVersion: string | null;
  readonly entries: readonly DraftEntry[];
  /** The list it would activate, without its version yet. */
  readonly list: Omit<PriceList, "version">;
};

/** A model the operator adds to an import. */
export type AddedModel = {
  readonly provider: Provider;
  readonly model: string;
  readonly region: string | null;
};

export type ApproveOutcome =
  | { readonly kind: "approved"; readonly version: string }
  /** The active list changed since the draft: import again. */
  | { readonly kind: "stale" }
  /** Approved or discarded already. */
  | { readonly kind: "not_open" }
  /** The gateway holds the version with other prices. */
  | { readonly kind: "conflict" };

/** A difference between the active list and the catalog's latest commit. */
export type DriftFinding = {
  /** `differs` today; `upcoming`: from `effectiveOn`, as announced. */
  readonly kind: "differs" | "upcoming";
  readonly provider: Provider;
  readonly model: string;
  readonly field: PriceField;
  readonly active: number | null;
  readonly catalog: number;
  readonly effectiveOn: string | null;
};

export type DriftCheck = {
  readonly checkedAt: string;
  readonly outcome: "ok" | "failed";
  /** Why it failed: a short code, never an answer's text. */
  readonly reason: string | null;
  readonly commit: string | null;
  readonly activeVersion: string | null;
  readonly findings: readonly DriftFinding[];
};

export type PriceBook = {
  /** The commit at the head of the catalog's branch, to pin an import to. */
  latestCommit(): Promise<string>;
  ownPrices(): OwnPrice[];
  /** Sets the operator's price of a model's field, replacing the last one. */
  setOwnPrice(input: OwnPriceInput, actor?: AuditActor): OwnPrice;
  removeOwnPrice(id: number, actor?: AuditActor): boolean;
  /**
   * Drafts the active list with the catalog's prices at `commit`, for its
   * models and the added ones, the operator's prices over them. Fails whole
   * when the catalog cannot be read; never changes the active list.
   */
  importDraft(
    request: { readonly commit: string; readonly added: readonly AddedModel[] },
    actor?: AuditActor,
  ): Promise<PriceDraft>;
  /** Drafts the active list with the operator's prices only. */
  draftFromOwnPrices(actor?: AuditActor): Promise<PriceDraft>;
  /**
   * The draft does not hold the operator's own prices as they are now: one
   * was set, changed or removed since it was made.
   */
  lacksOwnPrices(draft: PriceDraft): boolean;
  /** Newest first. */
  drafts(): PriceDraft[];
  draft(id: number): PriceDraft | null;
  /** Activates the draft on the gateway as a new version: the operator's call. */
  approve(id: number): Promise<ApproveOutcome>;
  discard(id: number): boolean;
  /** Compares the active list with the catalog's latest commit: alerts only. */
  checkDrift(): Promise<DriftCheck>;
  /**
   * Checks when the last check failed or is a day old or more; null
   * otherwise. Called at each tick: a failed check is tried again at the
   * next one.
   */
  checkDriftIfDue(): Promise<DriftCheck | null>;
  lastCheck(): DriftCheck | null;
};

export const PRICES_MIGRATIONS: readonly string[] = [
  `CREATE TABLE own_prices (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    field TEXT NOT NULL,
    micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
    source TEXT NOT NULL,
    checked_on TEXT NOT NULL,
    note TEXT NOT NULL,
    set_at TEXT NOT NULL,
    UNIQUE (provider, model, field)
  ) STRICT`,
  `CREATE TABLE price_drafts (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    commit_sha TEXT,
    base_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'discarded')),
    approved_version TEXT UNIQUE,
    decided_at TEXT,
    entries TEXT NOT NULL,
    list TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE price_checks (
    id INTEGER PRIMARY KEY,
    checked_at TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'failed')),
    reason TEXT,
    commit_sha TEXT,
    active_version TEXT,
    findings TEXT NOT NULL
  ) STRICT`,
];

/** The provider's official pricing page: the source of a model new to the list. */
export const OFFICIAL_PRICING_PAGES: Record<Provider, string> = {
  openai: "https://developers.openai.com/api/docs/pricing",
  gemini: "https://cloud.google.com/vertex-ai/generative-ai/pricing",
  mistral: "https://docs.mistral.ai/inference/pricing",
};

const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (day) =>
      new Date(`${day}T00:00:00Z`).toISOString().startsWith(day) &&
      !Number.isNaN(Date.parse(day)),
    "not a calendar day",
  );

export const ownPriceInputSchema = z.strictObject({
  provider: z.enum(PROVIDERS),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  field: z.string().regex(PRICE_FIELD),
  microUsd: z.number().int().nonnegative().max(1_000_000_000_000),
  source: z.url({ protocol: /^https$/ }).max(500),
  checkedOn: calendarDay,
  note: z.string().max(200),
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fields in a stable order: base, page, tiers by size, batch. */
const FIELD_ORDER = ["input", "cachedInput", "cacheWrite", "output"];
function fieldRank(field: PriceField): [number, number, number] {
  const token = (name: string) => FIELD_ORDER.indexOf(name);
  if (field === "page") return [1, 0, 0];
  const tier = /^tiers\.(\d+)\.(\w+)$/.exec(field);
  if (tier !== null) return [2, Number(tier[1]), token(tier[2] ?? "")];
  const batch = /^batch\.(\w+)$/.exec(field);
  if (batch !== null) return [3, 0, token(batch[1] ?? "")];
  return [0, 0, token(field)];
}
function byField(a: PriceField, b: PriceField): number {
  const [x, y] = [fieldRank(a), fieldRank(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

const keyOf = (provider: Provider, model: string) => `${provider}/${model}`;

type OwnPriceRow = {
  id: number;
  provider: Provider;
  model: string;
  field: string;
  micro_usd: number;
  source: string;
  checked_on: string;
  note: string;
  set_at: string;
};

type DraftRow = {
  id: number;
  created_at: string;
  commit_sha: string | null;
  base_version: string;
  status: DraftStatus;
  approved_version: string | null;
  entries: string;
  list: string;
};

type CheckRow = {
  checked_at: string;
  outcome: "ok" | "failed";
  reason: string | null;
  commit_sha: string | null;
  active_version: string | null;
  findings: string;
};

const ownPriceOf = (row: OwnPriceRow): OwnPrice => ({
  id: row.id,
  provider: row.provider,
  model: row.model,
  field: row.field,
  microUsd: row.micro_usd,
  source: row.source,
  checkedOn: row.checked_on,
  note: row.note,
  setAt: row.set_at,
});

const draftOf = (row: DraftRow): PriceDraft => ({
  id: row.id,
  createdAt: row.created_at,
  commit: row.commit_sha,
  baseVersion: row.base_version,
  status: row.status,
  approvedVersion: row.approved_version,
  entries: (JSON.parse(row.entries) as StoredDraftEntry[]).map((entry) => ({
    ...entry,
    missing: entry.incomplete
      ? missingPrices(
          new Map(
            entry.fields.flatMap((field) =>
              field.proposed === null ? [] : [[field.field, field.proposed]],
            ),
          ),
        )
      : [],
  })),
  list: JSON.parse(row.list),
});

const checkOf = (row: CheckRow): DriftCheck => ({
  checkedAt: row.checked_at,
  outcome: row.outcome,
  reason: row.reason,
  commit: row.commit_sha,
  activeVersion: row.active_version,
  findings: JSON.parse(row.findings),
});

/** USD per million tokens or per page, for a mail. */
const usd = (micro: number | null) =>
  micro === null ? "-" : `${(micro / 1_000_000).toString()} $`;

export function createPriceBook(dependencies: {
  readonly db: Database;
  readonly auditLog: AuditLog;
  readonly gateway: Pick<GatewayClient, "priceList" | "activatePriceList">;
  readonly catalog: ModelsDevSource;
  /** Null: no mail, the alert stays in the admin. */
  readonly mailer: Mailer | null;
  readonly log?: (line: {
    readonly level: "error";
    readonly msg: string;
    readonly reason: string;
  }) => void;
  readonly now?: () => number;
}): PriceBook {
  const { db, auditLog, gateway, catalog } = dependencies;
  const now = dependencies.now ?? Date.now;
  migrate(db, "prices", PRICES_MIGRATIONS);

  const today = () => new Date(now()).toISOString().slice(0, 10);
  const nowIso = () => new Date(now()).toISOString();

  const listOwnPrices = db.query<OwnPriceRow, []>(
    "SELECT * FROM own_prices ORDER BY provider, model, field",
  );
  const upsertOwnPrice = db.query<OwnPriceRow, Record<string, string | number>>(
    `INSERT INTO own_prices (provider, model, field, micro_usd, source, checked_on, note, set_at)
     VALUES ($provider, $model, $field, $micro_usd, $source, $checked_on, $note, $set_at)
     ON CONFLICT (provider, model, field) DO UPDATE SET
       micro_usd = excluded.micro_usd, source = excluded.source,
       checked_on = excluded.checked_on, note = excluded.note, set_at = excluded.set_at
     RETURNING *`,
  );
  const ownPriceById = db.query<OwnPriceRow, [number]>(
    "SELECT * FROM own_prices WHERE id = ?",
  );
  const deleteOwnPrice = db.query("DELETE FROM own_prices WHERE id = ?");
  const insertDraft = db.query<{ id: number }, Record<string, string | null>>(
    `INSERT INTO price_drafts (created_at, commit_sha, base_version, status, entries, list)
     VALUES ($created_at, $commit_sha, $base_version, 'draft', $entries, $list)
     RETURNING id`,
  );
  const draftRows = db.query<DraftRow, []>(
    "SELECT * FROM price_drafts ORDER BY id DESC",
  );
  const draftRow = db.query<DraftRow, [number]>(
    "SELECT * FROM price_drafts WHERE id = ?",
  );
  const decideDraft = db.query(
    "UPDATE price_drafts SET status = ?, approved_version = ?, decided_at = ? WHERE id = ? AND status = 'draft'",
  );
  const approvedVersions = db.query<{ approved_version: string }, [string]>(
    "SELECT approved_version FROM price_drafts WHERE approved_version LIKE ?",
  );
  const insertCheck = db.query(
    `INSERT INTO price_checks (checked_at, outcome, reason, commit_sha, active_version, findings)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const latestCheck = db.query<CheckRow, []>(
    "SELECT * FROM price_checks ORDER BY id DESC LIMIT 1",
  );
  const latestOkCheck = db.query<CheckRow, []>(
    "SELECT * FROM price_checks WHERE outcome = 'ok' ORDER BY id DESC LIMIT 1",
  );

  function ownPricesByModel(): Map<string, OwnPrice[]> {
    const byModel = new Map<string, OwnPrice[]>();
    for (const own of listOwnPrices.all().map(ownPriceOf)) {
      const key = keyOf(own.provider, own.model);
      byModel.set(key, [...(byModel.get(key) ?? []), own]);
    }
    return byModel;
  }

  /** One entry of a draft: active, catalog and the operator's prices merged. */
  function draftEntry(input: {
    provider: Provider;
    model: string;
    region: string | null;
    active: ModelPrice | null;
    catalog: CatalogPrice | null | "not_read";
    ownPrices: readonly OwnPrice[];
  }): { entry: StoredDraftEntry; price: ModelPrice | null } {
    const { active, ownPrices } = input;
    const activeFields: PriceFields =
      active === null ? new Map() : priceFieldsOf(active);
    const catalogPrice = input.catalog === "not_read" ? null : input.catalog;
    const catalogFields: PriceFields = catalogPrice?.fields ?? new Map();
    const ownFields = new Map(
      ownPrices.map((own) => [own.field, own.microUsd]),
    );
    const proposed = new Map(activeFields);
    for (const [field, value] of catalogFields) proposed.set(field, value);
    for (const [field, value] of ownFields) proposed.set(field, value);

    const read = input.catalog !== "not_read" && input.catalog !== null;
    const fields: FieldChange[] = [...proposed.keys()]
      .sort(byField)
      .map((field) => {
        const activeValue = activeFields.get(field) ?? null;
        const proposedValue = proposed.get(field) ?? null;
        const catalogValue = catalogFields.get(field) ?? null;
        const ownValue = ownFields.get(field) ?? null;
        const kind: FieldChange["kind"] =
          activeValue === null
            ? "added"
            : proposedValue !== activeValue
              ? "changed"
              : read && catalogValue === null && ownValue === null
                ? "missing"
                : "same";
        return {
          field,
          kind,
          active: activeValue,
          catalog: catalogValue,
          own: ownValue,
          proposed: proposedValue,
        };
      });

    // A field is checked when the operator set it himself, or when it keeps
    // the value of an active entry that was not to confirm.
    const checked = (change: FieldChange) =>
      change.own !== null ||
      (active !== null &&
        !active.toConfirm &&
        change.kind !== "added" &&
        change.proposed === change.active);
    const latestOwnPrice = [...ownPrices].sort((a, b) =>
      a.checkedOn < b.checkedOn ? 1 : -1,
    )[0];
    const parts = pricePartsOf(proposed);
    const price: ModelPrice | null =
      parts === null
        ? null
        : {
            provider: input.provider,
            model: input.model,
            ...(active?.aliases !== undefined && { aliases: active.aliases }),
            toConfirm: !fields.every(checked),
            source:
              latestOwnPrice?.source ??
              active?.source ??
              OFFICIAL_PRICING_PAGES[input.provider],
            checkedOn:
              latestOwnPrice?.checkedOn ?? active?.checkedOn ?? today(),
            ...(input.region !== null && { region: input.region }),
            ...parts,
          };
    const changed =
      fields.some((f) => f.kind === "added" || f.kind === "changed") ||
      (price !== null &&
        active !== null &&
        (price.toConfirm !== active.toConfirm ||
          price.source !== active.source ||
          price.checkedOn !== active.checkedOn ||
          price.region !== active.region));
    return {
      price,
      entry: {
        provider: input.provider,
        model: input.model,
        region: input.region,
        status: active === null ? "new" : changed ? "changed" : "unchanged",
        catalog:
          input.catalog === "not_read"
            ? "not_read"
            : input.catalog === null
              ? "absent"
              : "found",
        fields,
        notes: catalogPrice?.notes ?? [],
        upcoming: (catalogPrice?.upcoming ?? []).map((change) => ({
          effectiveOn: change.effectiveOn,
          fields: Object.fromEntries(change.fields),
        })),
        incomplete: price === null,
      },
    };
  }

  async function makeDraft(
    commit: string | null,
    added: readonly AddedModel[],
    actor: AuditActor,
  ): Promise<PriceDraft> {
    const active = await gateway.priceList();
    const ownByModel = ownPricesByModel();
    const targets = new Map<
      string,
      {
        provider: Provider;
        model: string;
        region: string | null;
        active: ModelPrice | null;
      }
    >();
    for (const price of active.models) {
      targets.set(keyOf(price.provider, price.model), {
        provider: price.provider,
        model: price.model,
        region: price.region ?? null,
        active: price,
      });
    }
    for (const model of added) {
      const key = keyOf(model.provider, model.model);
      const known = targets.get(key);
      targets.set(key, {
        provider: model.provider,
        model: model.model,
        region: model.region ?? known?.region ?? null,
        active: known?.active ?? null,
      });
    }
    for (const list of ownByModel.values()) {
      const first = list[0];
      if (first === undefined) continue;
      const key = keyOf(first.provider, first.model);
      if (!targets.has(key)) {
        targets.set(key, {
          provider: first.provider,
          model: first.model,
          region: null,
          active: null,
        });
      }
    }

    const entries: StoredDraftEntry[] = [];
    const models: ModelPrice[] = [];
    const day = today();
    for (const target of targets.values()) {
      const catalogPrice =
        commit === null
          ? ("not_read" as const)
          : await catalog.price(commit, target.provider, target.model, {
              region: target.region,
              day,
            });
      const { entry, price } = draftEntry({
        ...target,
        catalog: catalogPrice,
        ownPrices: ownByModel.get(keyOf(target.provider, target.model)) ?? [],
      });
      entries.push(entry);
      if (price !== null) models.push(price);
    }
    const importedFrom =
      commit === null
        ? active.importedFrom
        : { catalog: "models.dev" as const, commit };
    const list: Omit<PriceList, "version"> = {
      currency: "USD",
      ...(importedFrom !== undefined && { importedFrom }),
      models,
    };
    const row = insertDraft.get({
      created_at: nowIso(),
      commit_sha: commit,
      base_version: active.version,
      entries: JSON.stringify(entries),
      list: JSON.stringify(list),
    });
    const id = row?.id ?? 0;
    auditLog.append(actor, "price_list.drafted", {
      draftId: id,
      baseVersion: active.version,
      commit,
      changes: entries.filter((entry) => entry.status !== "unchanged").length,
    });
    const draft = draftRow.get(id);
    if (draft === null) throw new Error("draft not recorded");
    return draftOf(draft);
  }

  function nextVersion(): string {
    const day = today();
    const taken = new Set(
      approvedVersions.all(`${day}.%`).map((row) => row.approved_version),
    );
    let n = 1;
    while (taken.has(`${day}.${n}`)) n += 1;
    return `${day}.${n}`;
  }

  /** Every difference between the active list and the catalog. */
  async function findingsAt(
    commit: string,
    active: PriceList,
  ): Promise<DriftFinding[]> {
    const ownByModel = ownPricesByModel();
    const findings: DriftFinding[] = [];
    for (const price of active.models) {
      const found = await catalog.price(commit, price.provider, price.model, {
        region: price.region ?? null,
        day: today(),
      });
      if (found === null) continue;
      const own = new Set(
        (ownByModel.get(keyOf(price.provider, price.model)) ?? []).map(
          (own) => own.field,
        ),
      );
      const activeFields = priceFieldsOf(price);
      const compare = (
        fields: PriceFields,
        kind: DriftFinding["kind"],
        effectiveOn: string | null,
      ) => {
        for (const field of [...fields.keys()].sort(byField)) {
          const value = fields.get(field) as number;
          const current = activeFields.get(field) ?? null;
          if (own.has(field) || current === value) continue;
          findings.push({
            kind,
            provider: price.provider,
            model: price.model,
            field,
            active: current,
            catalog: value,
            effectiveOn,
          });
        }
      };
      compare(found.fields, "differs", null);
      for (const change of found.upcoming) {
        compare(change.fields, "upcoming", change.effectiveOn);
      }
    }
    return findings;
  }

  async function mailFindings(check: DriftCheck, previous: DriftCheck | null) {
    const mailer = dependencies.mailer;
    if (mailer === null || check.findings.length === 0) return;
    if (
      previous !== null &&
      JSON.stringify(previous.findings) === JSON.stringify(check.findings)
    ) {
      return;
    }
    const differs = check.findings.filter((f) => f.kind === "differs");
    const upcoming = check.findings.filter((f) => f.kind === "upcoming");
    const line = (f: DriftFinding) =>
      `- ${PROVIDER_LABELS[f.provider]} ${f.model}, ${priceFieldLabel(f.field)} : ${usd(f.active)} dans la grille, ${usd(f.catalog)} dans models.dev${f.effectiveOn === null ? "" : ` à partir du ${formatDay(f.effectiveOn)}`}`;
    const counts = [
      differs.length > 0 &&
        `${formatCountOf(differs.length, "écart", "écarts")} avec models.dev`,
      upcoming.length > 0 &&
        `${formatCountOf(upcoming.length, "prix annoncé", "prix annoncés")}`,
    ].filter((count) => count !== false);
    try {
      await mailer.send({
        to: mailer.operatorEmail,
        subject: `Grille de prix : ${counts.join(", ")}`,
        text: [
          `Le contrôle quotidien a comparé la grille en service (${check.activeVersion}) avec models.dev au commit ${check.commit}.`,
          ...(differs.length > 0
            ? ["", "Prix qui diffèrent aujourd'hui :", ...differs.map(line)]
            : []),
          ...(upcoming.length > 0
            ? ["", "Prix annoncés par models.dev :", ...upcoming.map(line)]
            : []),
          "",
          "Rien n'a changé : la grille en service reste la référence. Vérifiez chaque prix sur la page officielle du fournisseur, puis importez un brouillon ou fixez le prix vous-même dans « Grille de prix ».",
        ].join("\n"),
      });
    } catch (error) {
      dependencies.log?.({
        level: "error",
        msg: "price drift mail not sent",
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  const book: PriceBook = {
    latestCommit: () => catalog.latestCommit(),
    ownPrices: () => listOwnPrices.all().map(ownPriceOf),

    setOwnPrice(input, actor = "operator") {
      const parsed = ownPriceInputSchema.parse(input);
      const row = upsertOwnPrice.get({
        provider: parsed.provider,
        model: parsed.model,
        field: parsed.field,
        micro_usd: parsed.microUsd,
        source: parsed.source,
        checked_on: parsed.checkedOn,
        note: parsed.note,
        set_at: nowIso(),
      });
      if (row === null) throw new Error("own price not recorded");
      auditLog.append(actor, "own_price.set", {
        provider: parsed.provider,
        model: parsed.model,
        field: parsed.field,
        microUsd: parsed.microUsd,
        source: parsed.source,
        checkedOn: parsed.checkedOn,
      });
      return ownPriceOf(row);
    },

    lacksOwnPrices(draft) {
      const held = new Map<string, number>();
      for (const entry of draft.entries) {
        for (const field of entry.fields) {
          if (field.own !== null) {
            held.set(
              `${keyOf(entry.provider, entry.model)}\n${field.field}`,
              field.own,
            );
          }
        }
      }
      const current = listOwnPrices.all().map(ownPriceOf);
      return (
        current.length !== held.size ||
        current.some(
          (own) =>
            held.get(`${keyOf(own.provider, own.model)}\n${own.field}`) !==
            own.microUsd,
        )
      );
    },

    removeOwnPrice(id, actor = "operator") {
      const row = ownPriceById.get(id);
      if (row === null) return false;
      deleteOwnPrice.run(id);
      auditLog.append(actor, "own_price.removed", {
        provider: row.provider,
        model: row.model,
        field: row.field,
      });
      return true;
    },

    async importDraft(request, actor = "operator") {
      const commit = commitSchema.parse(request.commit);
      for (const model of request.added) {
        if (model.region !== null) providerLocationSchema.parse(model.region);
      }
      return makeDraft(commit, request.added, actor);
    },

    draftFromOwnPrices: (actor = "operator") => makeDraft(null, [], actor),

    drafts: () => draftRows.all().map(draftOf),

    draft(id) {
      const row = draftRow.get(id);
      return row === null ? null : draftOf(row);
    },

    async approve(id) {
      const draft = book.draft(id);
      if (draft === null || draft.status !== "draft") {
        return { kind: "not_open" };
      }
      const current = await gateway.priceList();
      if (current.version !== draft.baseVersion) return { kind: "stale" };
      const version = nextVersion();
      const list = priceListSchema.parse({ version, ...draft.list });
      if ((await gateway.activatePriceList(list)) === "conflict") {
        return { kind: "conflict" };
      }
      decideDraft.run("approved", version, nowIso(), id);
      auditLog.append("operator", "price_list.approved", {
        draftId: id,
        version,
        baseVersion: draft.baseVersion,
        commit: draft.commit,
        models: list.models.length,
      });
      return { kind: "approved", version };
    },

    discard(id) {
      const changed = decideDraft.run("discarded", null, nowIso(), id).changes;
      if (changed === 0) return false;
      auditLog.append("operator", "price_list.draft_discarded", {
        draftId: id,
      });
      return true;
    },

    async checkDrift() {
      const previousRow = latestOkCheck.get();
      const previous = previousRow === null ? null : checkOf(previousRow);
      let check: DriftCheck;
      try {
        const commit = await catalog.latestCommit();
        const active = await gateway.priceList();
        check = {
          checkedAt: nowIso(),
          outcome: "ok",
          reason: null,
          commit,
          activeVersion: active.version,
          findings: await findingsAt(commit, active),
        };
      } catch (error) {
        check = {
          checkedAt: nowIso(),
          outcome: "failed",
          reason:
            error instanceof CatalogUnavailableError
              ? error.reason
              : error instanceof Error
                ? error.name
                : "unknown",
          commit: null,
          activeVersion: null,
          findings: [],
        };
      }
      insertCheck.run(
        check.checkedAt,
        check.outcome,
        check.reason,
        check.commit,
        check.activeVersion,
        JSON.stringify(check.findings),
      );
      if (check.outcome === "ok") await mailFindings(check, previous);
      return check;
    },

    async checkDriftIfDue() {
      const last = latestCheck.get();
      if (
        last !== null &&
        last.outcome === "ok" &&
        now() - Date.parse(last.checked_at) < DAY_MS
      ) {
        return null;
      }
      return book.checkDrift();
    },

    lastCheck() {
      const row = latestCheck.get();
      return row === null ? null : checkOf(row);
    },
  };
  return book;
}

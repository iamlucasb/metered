import { commitSchema, type Provider } from "@iamlucasb/metered-protocol";
import { z } from "zod";
import type { PriceField, PriceFields } from "./price-fields";

// The models.dev catalog (MIT), read as an aid and never as the reference
// (ADR 0028): one model file at a pinned commit of its git repository, from
// raw.githubusercontent.com, parsed as TOML (Bun's parser: it reads data,
// it runs nothing) and checked with Zod before any price is resolved.

/** The catalog's repository and the branch its site is deployed from. */
const REPOSITORY = "anomalyco/models.dev";
const BRANCH = "dev";

/** The catalog's provider of each gateway provider: Gemini goes through Vertex AI. */
export const MODELS_DEV_PROVIDERS: Record<Provider, string> = {
  openai: "openai",
  gemini: "google-vertex",
  mistral: "mistral",
};

/** A model file is a few kilobytes; nothing larger is read. */
const MAX_FILE_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;

/** Model ids the catalog names its files with: no path, no dot first. */
const MODEL_FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The catalog could not be read, or did not hold what was expected. */
export class CatalogUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`models.dev unavailable: ${reason}`);
    this.name = "CatalogUnavailableError";
  }
}

/** Where and when a price is resolved: the route's region, and the day. */
export type PriceContext = {
  /** The entry's region; null when the price list does not state it. */
  readonly region: string | null;
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
};

/** A model's prices in the catalog, resolved for a region and a day. */
export type CatalogPrice = {
  /** Integer micro-dollars per field; empty when the catalog has none. */
  readonly fields: PriceFields;
  /** What the gateway's price list cannot hold, or what was not resolved. */
  readonly notes: readonly string[];
  /** Prices the catalog announces from a later day, the earliest first. */
  readonly upcoming: readonly {
    readonly effectiveOn: string;
    readonly fields: PriceFields;
  }[];
};

export type ModelsDevSource = {
  /** The commit at the head of the catalog's branch. */
  latestCommit(): Promise<string>;
  /**
   * The model's prices at a full commit hash; null when the catalog has no
   * file for the model.
   */
  price(
    commit: string,
    provider: Provider,
    model: string,
    at: PriceContext,
  ): Promise<CatalogPrice | null>;
};

// The part of a model file this reads: its cost, in the catalog's schema 2.
// A cost this does not understand is refused, never half read.

const priceSchema = z.number().nonnegative();
const conditionValue = z.union([z.string(), z.number(), z.boolean()]);
const conditionSchema = z.union([
  z.strictObject({ equals: conditionValue }),
  z.strictObject({ in: z.array(conditionValue) }),
  z.strictObject({ gt: z.union([z.number(), z.string()]) }),
  z.strictObject({ gte: z.union([z.number(), z.string()]) }),
  z.strictObject({ lt: z.union([z.number(), z.string()]) }),
  z.strictObject({ lte: z.union([z.number(), z.string()]) }),
]);
type Condition = z.infer<typeof conditionSchema>;
type When = {
  [key: string]: Condition | When | When[] | undefined;
};
const whenSchema: z.ZodType<When> = z.lazy(() =>
  z.record(
    z.string(),
    z.union([conditionSchema, whenSchema, z.array(whenSchema)]),
  ),
);
const cachePricesSchema = z.strictObject({
  read: priceSchema.optional(),
  write: z.union([priceSchema, z.record(z.string(), priceSchema)]).optional(),
  storage: priceSchema.optional(),
});
const cacheSchema = cachePricesSchema.extend({
  explicit: cachePricesSchema.optional(),
});
const inputSchema = z.strictObject({
  unit: z.string().optional(),
  price: priceSchema,
  cache: cacheSchema.optional(),
  overrides: z
    .array(
      z.strictObject({
        when: whenSchema,
        price: priceSchema.optional(),
        cache: cacheSchema.optional(),
      }),
    )
    .optional(),
});
const outputSchema = z.strictObject({
  unit: z.string().optional(),
  price: priceSchema,
  reasoning: priceSchema.optional(),
  overrides: z
    .array(
      z.strictObject({
        when: whenSchema,
        price: priceSchema.optional(),
        reasoning: priceSchema.optional(),
      }),
    )
    .optional(),
});
const modalitySchema = z.strictObject({
  input: inputSchema.optional(),
  output: outputSchema.optional(),
});
type Factor = number | { [key: string]: Factor };
const factorSchema: z.ZodType<Factor> = z.lazy(() =>
  z.union([z.number().nonnegative(), z.record(z.string(), factorSchema)]),
);
const costSchema = z.strictObject({
  text: modalitySchema.optional(),
  image: modalitySchema.optional(),
  audio: modalitySchema.optional(),
  video: modalitySchema.optional(),
  web_search: z.unknown().optional(),
  multipliers: z
    .array(z.strictObject({ when: whenSchema, factor: factorSchema }))
    .optional(),
});
type Cost = z.infer<typeof costSchema>;
const modelFileSchema = z.looseObject({ cost: costSchema.optional() });

const NOTES = {
  noPrice: "Le catalogue ne donne aucun prix.",
  notTokens: "Le catalogue ne donne pas de prix par token pour le texte.",
  region:
    "Le prix varie selon la région d'appel, que la grille n'indique pas pour ce modèle : le prix hors région est retenu. Pour celui de votre région, importez le modèle sous la forme fournisseur/modèle@région, par exemple @eu.",
  condition:
    "Une règle de prix dépend d'un critère que la passerelle ignore : non appliquée.",
  storage:
    "Stockage du cache facturé à l'heure : la passerelle ne le mesure pas.",
  explicitCache:
    "Cache explicite tarifé à part : la passerelle ne le distingue pas.",
  reasoning:
    "Raisonnement tarifé à part de la sortie : la grille le compte comme sortie.",
  modality:
    "Une autre modalité (image, audio, vidéo) a son propre prix : la grille prend celui du texte.",
  webSearch: "Recherche web facturée à part : la passerelle ne la mesure pas.",
} as const;
const cacheWriteNote = (duration: string) =>
  `Écriture en cache tarifée par durée : celle de ${duration} est retenue.`;

/** Three-valued: a condition the gateway cannot decide is unknown (null). */
type Truth = boolean | null;

type Situation = PriceContext & {
  /** The call's input size: null where tiers are resolved apart. */
  readonly context: number | null;
};

function compare(actual: string | number, condition: Condition): boolean {
  if ("equals" in condition) return actual === condition.equals;
  if ("in" in condition) return condition.in.includes(actual);
  if ("gt" in condition) return actual > condition.gt;
  if ("gte" in condition) return actual >= condition.gte;
  if ("lt" in condition) return actual < condition.lt;
  return actual <= condition.lte;
}

function evaluate(when: When, situation: Situation): Truth {
  const results: Truth[] = Object.entries(when).map(([key, value]): Truth => {
    if (value === undefined) return true;
    if (key === "not") {
      const inner = evaluate(value as When, situation);
      return inner === null ? null : !inner;
    }
    if (key === "all" || key === "any") {
      const parts = (value as When[]).map((part) => evaluate(part, situation));
      if (key === "all") {
        if (parts.includes(false)) return false;
        return parts.includes(null) ? null : true;
      }
      if (parts.includes(true)) return true;
      return parts.includes(null) ? null : false;
    }
    const condition = value as Condition;
    // The gateway's calls use the standard tier: no service tier is set.
    if (key === "service_tier") return false;
    if (key === "region") {
      return situation.region === null
        ? null
        : compare(situation.region, condition);
    }
    if (key === "date") return compare(situation.day, condition);
    if (key === "context") {
      return situation.context === null
        ? null
        : compare(situation.context, condition);
    }
    return null;
  });
  if (results.includes(false)) return false;
  return results.includes(null) ? null : true;
}

/** Every key a condition names, nested ones included. */
function conditionKeys(when: When): string[] {
  return Object.entries(when).flatMap(([key, value]) => {
    if (key === "not") return conditionKeys(value as When);
    if (key === "all" || key === "any") {
      return (value as When[]).flatMap(conditionKeys);
    }
    return [key];
  });
}

/** The input size above which a context override applies, or null. */
function contextThreshold(when: When): number | null {
  const keys = Object.keys(when);
  const { context } = when;
  const condition = context as Condition | undefined;
  if (keys.length !== 1 || condition === undefined) return null;
  if ("gt" in condition && typeof condition.gt === "number") {
    return condition.gt;
  }
  if ("gte" in condition && typeof condition.gte === "number") {
    return condition.gte - 1;
  }
  return null;
}

/** The factor a multiplier gives one text price, such as `input.price`. */
function factorFor(factor: Factor, path: readonly string[]): number | null {
  let current: Factor = factor;
  for (const key of ["text", ...path]) {
    if (typeof current === "number") return current;
    const next: Factor | undefined = current[key];
    if (next === undefined) return 1;
    current = next;
  }
  return typeof current === "number" ? current : null;
}

/** Text prices in USD, before multipliers. */
type TextPrices = {
  input: number | undefined;
  cachedInput: number | undefined;
  cacheWrite: number | undefined;
  output: number | undefined;
};

const FIELD_PATHS: Record<keyof TextPrices, readonly string[]> = {
  input: ["input", "price"],
  cachedInput: ["input", "cache", "read"],
  cacheWrite: ["input", "cache", "write"],
  output: ["output"],
};

/** Minutes in a duration such as `30m`, `1h` or `12h`; null otherwise. */
function minutesOf(duration: string): number | null {
  const match = /^(\d+)([mhd])$/.exec(duration);
  if (match === null) return null;
  return Number(match[1]) * { m: 1, h: 60, d: 1440 }[match[2] as "m"];
}

function cacheWriteOf(
  write: number | Record<string, number> | undefined,
  notes: Set<string>,
): number | undefined {
  if (write === undefined || typeof write === "number") return write;
  const shortest = Object.keys(write)
    .filter((duration) => minutesOf(duration) !== null)
    .sort((a, b) => (minutesOf(a) ?? 0) - (minutesOf(b) ?? 0))[0];
  if (shortest === undefined) return undefined;
  notes.add(cacheWriteNote(shortest));
  return write[shortest];
}

/** The text prices for a situation: matching overrides merged in order. */
function textPricesAt(
  cost: Cost,
  situation: Situation,
  notes: Set<string>,
): TextPrices {
  const input = cost.text?.input;
  const output = cost.text?.output;
  let inputPrice = input?.price;
  let cache = input?.cache;
  for (const override of input?.overrides ?? []) {
    const truth = evaluate(override.when, situation);
    if (truth === null && contextThreshold(override.when) === null) {
      notes.add(NOTES.condition);
    }
    if (truth !== true) continue;
    inputPrice = override.price ?? inputPrice;
    cache = { ...cache, ...override.cache };
  }
  let outputPrice = output?.price;
  for (const override of output?.overrides ?? []) {
    const truth = evaluate(override.when, situation);
    if (truth === null && contextThreshold(override.when) === null) {
      notes.add(NOTES.condition);
    }
    if (truth !== true) continue;
    outputPrice = override.price ?? outputPrice;
  }
  return {
    input: inputPrice,
    cachedInput: cache?.read,
    cacheWrite: cacheWriteOf(cache?.write, notes),
    output: outputPrice,
  };
}

/** Integer micro-dollars per field, multipliers applied. */
function fieldsAt(
  cost: Cost,
  situation: Situation,
  prefix: string,
  notes: Set<string>,
): Map<PriceField, number> {
  const prices = textPricesAt(cost, situation, notes);
  const factors = { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 };
  for (const multiplier of cost.multipliers ?? []) {
    const truth = evaluate(multiplier.when, situation);
    if (truth === null) {
      const keys = conditionKeys(multiplier.when);
      notes.add(keys.includes("region") ? NOTES.region : NOTES.condition);
    }
    if (truth !== true) continue;
    for (const field of Object.keys(factors) as (keyof TextPrices)[]) {
      const factor = factorFor(multiplier.factor, FIELD_PATHS[field]);
      if (factor === null) notes.add(NOTES.condition);
      else factors[field] *= factor;
    }
  }
  const fields = new Map<PriceField, number>();
  for (const field of Object.keys(factors) as (keyof TextPrices)[]) {
    const price = prices[field];
    if (price === undefined) continue;
    fields.set(
      `${prefix}${field}`,
      Math.round(Math.round(price * 1_000_000) * factors[field]),
    );
  }
  return fields;
}

/** The context sizes of the overrides that make tiers, smallest first. */
function tierSizesOf(cost: Cost): number[] {
  const overrides = [
    ...(cost.text?.input?.overrides ?? []),
    ...(cost.text?.output?.overrides ?? []),
  ];
  const sizes = overrides
    .map((override) => contextThreshold(override.when))
    .filter((size): size is number => size !== null && size > 0);
  return [...new Set(sizes)].sort((a, b) => a - b);
}

/** Every field at a day: base prices, and one tier per context override. */
function allFieldsAt(
  cost: Cost,
  at: PriceContext,
  notes: Set<string>,
): Map<PriceField, number> {
  const fields = fieldsAt(cost, { ...at, context: 0 }, "", notes);
  for (const size of tierSizesOf(cost)) {
    const tier = fieldsAt(
      cost,
      { ...at, context: size + 1 },
      `tiers.${size}.`,
      notes,
    );
    for (const [field, value] of tier) fields.set(field, value);
  }
  return fields;
}

/** Days after `day` from which a date condition may change the prices. */
function laterDates(cost: Cost, day: string): string[] {
  const whens = [
    ...(cost.multipliers ?? []).map((multiplier) => multiplier.when),
    ...(cost.text?.input?.overrides ?? []).map((override) => override.when),
    ...(cost.text?.output?.overrides ?? []).map((override) => override.when),
  ];
  const dates = new Set<string>();
  const visit = (when: When) => {
    for (const [key, value] of Object.entries(when)) {
      if (key === "not") visit(value as When);
      else if (key === "all" || key === "any") (value as When[]).forEach(visit);
      else if (key === "date") {
        const condition = value as Condition;
        if ("gte" in condition && typeof condition.gte === "string") {
          dates.add(condition.gte);
        }
        if ("gt" in condition && typeof condition.gt === "string") {
          const next = new Date(`${condition.gt}T00:00:00Z`);
          next.setUTCDate(next.getUTCDate() + 1);
          dates.add(next.toISOString().slice(0, 10));
        }
      }
    }
  };
  whens.forEach(visit);
  return [...dates].filter((date) => date > day).sort();
}

function sameFields(a: PriceFields, b: PriceFields): boolean {
  return a.size === b.size && [...a].every(([key, v]) => b.get(key) === v);
}

/** The catalog's cost resolved for a region and a day. */
function resolve(cost: Cost | undefined, at: PriceContext): CatalogPrice {
  if (cost?.text?.input === undefined && cost?.text?.output === undefined) {
    return { fields: new Map(), notes: [NOTES.noPrice], upcoming: [] };
  }
  const unit = cost.text?.input?.unit ?? cost.text?.output?.unit ?? "token";
  if (unit !== "token") {
    return { fields: new Map(), notes: [NOTES.notTokens], upcoming: [] };
  }
  const notes = new Set<string>();
  const fields = allFieldsAt(cost, at, notes);
  const upcoming: { effectiveOn: string; fields: PriceFields }[] = [];
  let previous: PriceFields = fields;
  for (const date of laterDates(cost, at.day)) {
    const later = allFieldsAt(cost, { ...at, day: date }, new Set());
    if (!sameFields(later, previous)) {
      upcoming.push({ effectiveOn: date, fields: later });
    }
    previous = later;
  }
  const input = cost.text?.input;
  if (input?.cache?.storage !== undefined) notes.add(NOTES.storage);
  if (input?.cache?.explicit !== undefined) notes.add(NOTES.explicitCache);
  const output = cost.text?.output;
  if (output?.reasoning !== undefined && output.reasoning !== output.price) {
    notes.add(NOTES.reasoning);
  }
  for (const modality of [cost.image, cost.audio, cost.video]) {
    if (
      modality?.input !== undefined &&
      (modality.input.price !== input?.price ||
        modality.input.cache?.read !== input?.cache?.read)
    ) {
      notes.add(NOTES.modality);
    }
  }
  if (cost.web_search !== undefined) notes.add(NOTES.webSearch);
  return { fields, notes: [...notes], upcoming };
}

/** A response's body, refused past `max` bytes. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    throw new CatalogUnavailableError("too large");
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
      throw new CatalogUnavailableError("too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export function createModelsDevSource(
  options: {
    readonly fetch?: (request: Request) => Promise<Response>;
    /** GitHub's raw files, then its API; other hosts for development only. */
    readonly rawBaseUrl?: string;
    readonly apiBaseUrl?: string;
    readonly timeoutMs?: number;
  } = {},
): ModelsDevSource {
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const rawBase = options.rawBaseUrl ?? "https://raw.githubusercontent.com";
  const apiBase = options.apiBaseUrl ?? "https://api.github.com";
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  /** One GET, no redirect followed, within the timeout. */
  async function get(url: string, accept: string): Promise<Response> {
    try {
      return await send(
        new Request(url, {
          headers: { accept, "user-agent": "metered-admin" },
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        }),
      );
    } catch (error) {
      throw new CatalogUnavailableError(
        error instanceof Error ? error.name : "unknown",
      );
    }
  }

  return {
    async latestCommit() {
      const response = await get(
        `${apiBase}/repos/${REPOSITORY}/commits/${BRANCH}`,
        "application/vnd.github.sha",
      );
      if (response.status === 403 || response.status === 429) {
        throw new CatalogUnavailableError("rate limited");
      }
      if (response.status !== 200) {
        throw new CatalogUnavailableError(`status ${response.status}`);
      }
      const commit = commitSchema.safeParse(
        (await readCapped(response, 1024)).trim(),
      );
      if (!commit.success) {
        throw new CatalogUnavailableError("unexpected answer");
      }
      return commit.data;
    },

    async price(commit, provider, model, at) {
      if (!commitSchema.safeParse(commit).success) {
        throw new Error(
          "A full commit hash (40 hexadecimal digits) is needed.",
        );
      }
      if (!MODEL_FILE_ID.test(model)) {
        throw new Error(`Not a model id the catalog files by: ${model}`);
      }
      const response = await get(
        `${rawBase}/${REPOSITORY}/${commit}/providers/${MODELS_DEV_PROVIDERS[provider]}/models/${model}.toml`,
        "text/plain",
      );
      if (response.status === 404) return null;
      if (response.status !== 200) {
        throw new CatalogUnavailableError(`status ${response.status}`);
      }
      const text = await readCapped(response, MAX_FILE_BYTES);
      let data: unknown;
      try {
        data = Bun.TOML.parse(text);
      } catch {
        throw new CatalogUnavailableError("not TOML");
      }
      const parsed = modelFileSchema.safeParse(data);
      if (!parsed.success) {
        throw new CatalogUnavailableError("unexpected cost");
      }
      return resolve(parsed.data.cost, at);
    },
  };
}

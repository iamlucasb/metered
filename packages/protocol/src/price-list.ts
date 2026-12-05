import { z } from "zod";

/** The providers the gateway relays calls to. */
export const PROVIDERS = ["openai", "gemini", "mistral"] as const;
export type Provider = (typeof PROVIDERS)[number];

/**
 * An amount of USD with at most six decimals, so it converts exactly to
 * integer micro-dollars.
 */
const usdAmountSchema = z
  .number()
  .nonnegative()
  .refine(
    (amount) => Math.abs(amount * 1e6 - Math.round(amount * 1e6)) < 1e-6,
    "at most six decimals (one micro-dollar)",
  );

/** A real calendar day, `YYYY-MM-DD`. */
const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((day) => {
    const date = new Date(`${day}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
  }, "not a calendar day");

const modelIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

/** USD per million tokens. */
const tokenPricesSchema = z.strictObject({
  input: usdAmountSchema,
  /** Input tokens read from the provider cache. Absent: priced as input. */
  cachedInput: usdAmountSchema.optional(),
  /** Input tokens written to the provider cache. Absent: priced as input. */
  cacheWrite: usdAmountSchema.optional(),
  /** Output tokens, reasoning included. */
  output: usdAmountSchema,
});
export type TokenPrices = z.infer<typeof tokenPricesSchema>;

/**
 * A provider's location, such as `global`, `eu` or `europe-west4`: where
 * prices hold. Not a region a call asks for (`region.ts`).
 */
export const providerLocationSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,30}$/);

/** A full git commit hash, 40 hexadecimal digits. */
export const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);

const modelPriceSchema = z
  .strictObject({
    provider: z.enum(PROVIDERS),
    /** The model id as the provider reports it in its response. */
    model: modelIdSchema,
    /** Other ids the provider reports for the same model (dated snapshots). */
    aliases: z.array(modelIdSchema).optional(),
    /** The price was not checked against the provider's list yet. */
    toConfirm: z.boolean(),
    /** The provider's official pricing page the price was read from. */
    source: z.url({ protocol: /^https$/ }),
    /** The day the price was read on that page, `YYYY-MM-DD`. */
    checkedOn: calendarDateSchema,
    /**
     * The region these prices hold for: the route the gateway uses for the
     * provider (for Vertex AI, `VERTEX_LOCATION`). Absent: not stated.
     */
    region: providerLocationSchema.optional(),
    /** USD per million tokens. */
    perMillionTokens: tokenPricesSchema.optional(),
    /**
     * Prices of a whole call whose input tokens are above `aboveInputTokens`
     * (a long prompt); the highest tier below the call's input applies.
     */
    tiers: z
      .array(
        z.strictObject({
          aboveInputTokens: z.number().int().positive(),
          perMillionTokens: tokenPricesSchema,
        }),
      )
      .min(1)
      .optional(),
    /** USD per unit billed outside tokens, such as a page of OCR. */
    perUnit: z
      .strictObject({ unit: z.literal("page"), price: usdAmountSchema })
      .optional(),
    /**
     * Prices of the provider's batch API, for reference: the gateway relays
     * no batch call, so it never prices with them.
     */
    batch: z.strictObject({ perMillionTokens: tokenPricesSchema }).optional(),
  })
  .refine(
    (price) =>
      price.perMillionTokens !== undefined || price.perUnit !== undefined,
    "a model needs a token price or a unit price",
  )
  .refine(
    (price) =>
      price.tiers === undefined || price.perMillionTokens !== undefined,
    "tiers need a base token price",
  )
  .refine(
    (price) =>
      new Set(price.tiers?.map((tier) => tier.aboveInputTokens)).size ===
      (price.tiers?.length ?? 0),
    "two tiers at the same input size",
  );

/**
 * A versioned price list: what each provider model costs the operator, read
 * by hand from each provider's official pricing page. Every usage record
 * keeps the version it was priced with, so a cost can be recomputed; bump
 * the version on any change.
 */
export const priceListSchema = z
  .strictObject({
    version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    currency: z.literal("USD"),
    /** The catalog commit an approved import read its prices from (ADR 0028). */
    importedFrom: z
      .strictObject({ catalog: z.literal("models.dev"), commit: commitSchema })
      .optional(),
    models: z.array(modelPriceSchema),
  })
  .superRefine((list, context) => {
    const seen = new Set<string>();
    for (const [index, price] of list.models.entries()) {
      for (const id of [price.model, ...(price.aliases ?? [])]) {
        const key = `${price.provider}/${id}`;
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            path: ["models", index],
            message: `${key} is priced twice`,
          });
        }
        seen.add(key);
      }
    }
  });

export type PriceList = z.infer<typeof priceListSchema>;
export type ModelPrice = PriceList["models"][number];

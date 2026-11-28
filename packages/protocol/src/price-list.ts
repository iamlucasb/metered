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

const modelIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const modelPriceSchema = z
  .strictObject({
    provider: z.enum(PROVIDERS),
    /** The model id as the provider reports it in its response. */
    model: modelIdSchema,
    /** Other ids the provider reports for the same model (dated snapshots). */
    aliases: z.array(modelIdSchema).optional(),
    /** The price was not checked against the provider's list yet. */
    toConfirm: z.boolean(),
    /** USD per million tokens. */
    perMillionTokens: z
      .strictObject({
        input: usdAmountSchema,
        /** Input tokens read from the provider cache. Absent: priced as input. */
        cachedInput: usdAmountSchema.optional(),
        /** Input tokens written to the provider cache. Absent: priced as input. */
        cacheWrite: usdAmountSchema.optional(),
        /** Output tokens, reasoning included. */
        output: usdAmountSchema,
      })
      .optional(),
    /** USD per unit billed outside tokens, such as a page of OCR. */
    perUnit: z
      .strictObject({ unit: z.literal("page"), price: usdAmountSchema })
      .optional(),
  })
  .refine(
    (price) =>
      price.perMillionTokens !== undefined || price.perUnit !== undefined,
    "a model needs a token price or a unit price",
  );

/**
 * A versioned price list: what each provider model costs the operator. Every
 * usage record keeps the version it was priced with, so a cost can be
 * recomputed; bump the version on any change.
 */
export const priceListSchema = z
  .strictObject({
    version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    currency: z.literal("USD"),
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

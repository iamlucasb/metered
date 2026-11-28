// Development support: a fictitious models.dev catalog for the example
// price list (`apps/gateway/prices/price-list.example.json`), in the
// catalog's schema 2, served by `bun run dev` on localhost. Fictitious
// model ids and prices only; the OCR model has no file, as in the real
// catalog's OCR models.

/** The head commit of the fictitious catalog. */
export const DEV_CATALOG_COMMIT = "0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e";

export const DEV_CATALOG_FILES: Record<string, string> = {
  "openai/models/example-openai-text-model": `schema = 2

[cost.text.input]
price = 1
cache = { read = 0.1, write = { "30m" = 1.25, "12h" = 2.5 } }

[[cost.text.input.overrides]]
when = { context = { gt = 200_000 } }
price = 2
cache = { read = 0.2 }

[cost.text.output]
price = 8

[[cost.text.output.overrides]]
when = { context = { gt = 200_000 } }
price = 12

[[cost.multipliers]]
when = { not = { region = { equals = "global" } } }
factor = { text = 1.1 }
`,
  "openai/models/example-openai-embedding-model": `schema = 2

[cost.text.input]
price = 0.01

[cost.text.output]
price = 0
`,
  "google-vertex/models/example-gemini-vision-model": `schema = 2

[cost.text.input]
price = 0.5
cache = { read = 0.05, storage = 1 }

[cost.text.output]
price = 3

[[cost.multipliers]]
when = { not = { region = { equals = "global" } } }
factor = { text = { input = { price = 1.1, cache = { read = 1.1 } }, output = 1.1 } }

[[cost.multipliers]]
when = { date = { gte = "2030-06-01" } }
factor = { text = { input = { price = 2, cache = { read = 2 } }, output = 2 } }
`,
  "mistral/models/example-mistral-embedding-model": `schema = 2

[cost.text.input]
price = 0.12

[cost.text.output]
price = 0
`,
};

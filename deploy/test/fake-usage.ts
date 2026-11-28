// What the stack test's fake providers answer (fake-providers.ts), shared
// with the test that prices it (stack-test.ts).

/** Every output carries it, so the test can prove none is logged or stored. */
export const OUTPUT_MARKER = "STACK-OUTPUT-MARKER";

/** The usage the fake providers report on success. */
export const FAKE_USAGE = {
  openaiResponses: { input: 120_000, cached: 20_000, output: 30_000 },
  openaiEmbeddings: { input: 500 },
  gemini: { prompt: 15_000, candidates: 2_000, thoughts: 1_000 },
  mistralOcr: { pages: 3 },
  mistralEmbeddings: { input: 1_000 },
} as const;

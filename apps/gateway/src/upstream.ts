import type { Provider } from "@iamlucasb/metered-protocol";
import type { Config } from "./config";
import { createVertexTokenSource } from "./vertex-token";

/** What a call asks of its provider. */
export type Operation =
  | "responses"
  | "embeddings"
  | "generateContent"
  | "streamGenerateContent"
  | "ocr";

/** Where a gateway path goes upstream. */
export type UpstreamCall = {
  readonly provider: Provider;
  readonly operation: Operation;
  /** The model, when the path names it (Gemini); otherwise read from the response. */
  readonly model: string | null;
  readonly url: string;
};

export type UpstreamMatch =
  | { readonly kind: "call"; readonly call: UpstreamCall }
  /** A known path whose provider has no credentials in this instance. */
  | { readonly kind: "not-configured"; readonly provider: Provider }
  | { readonly kind: "unknown" };

/**
 * The gateway's paths and their providers, as the client library builds them:
 * - `/openai/responses`, `/openai/embeddings`: OpenAI, on its base URL;
 * - `/genai/v1beta/models/{model}:generateContent` (and
 *   `:streamGenerateContent`): the Gemini API shape, sent to the same model
 *   on Vertex AI, at the configured project and location;
 * - `/v1/ocr`, `/v1/embeddings`: Mistral.
 * Each provider is called with the operator's credentials, as a bearer token.
 */
export type Upstream = {
  match(pathname: string, search: string): UpstreamMatch;
  /** The bearer token for a provider; throws when it cannot be obtained. */
  credentials(provider: Provider): Promise<string>;
};

const GEMINI_PATH =
  /^\/genai\/(?:v1|v1beta)\/models\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}):(generateContent|streamGenerateContent)$/;

/**
 * The query sent upstream: only `alt=sse` on a Gemini stream. The gateway
 * refuses any other query before sending (`call-checks.ts`); this keeps
 * anything else from reaching a provider all the same.
 */
function forwardedSearch(operation: Operation, search: string): string {
  const sse =
    operation === "streamGenerateContent" &&
    new URLSearchParams(search).get("alt") === "sse";
  return sse ? "?alt=sse" : "";
}

export function createUpstream(config: Config): Upstream {
  const vertexTokens =
    config.vertex === null
      ? null
      : createVertexTokenSource(config.vertex.account);

  function openai(operation: Operation, path: string) {
    if (config.openai === null) {
      return { kind: "not-configured", provider: "openai" } as const;
    }
    return {
      kind: "call",
      call: {
        provider: "openai",
        operation,
        model: null,
        url: `${config.openai.baseUrl}${path}`,
      },
    } as const;
  }

  function mistral(operation: Operation, path: string) {
    if (config.mistral === null) {
      return { kind: "not-configured", provider: "mistral" } as const;
    }
    return {
      kind: "call",
      call: {
        provider: "mistral",
        operation,
        model: null,
        url: `${config.mistral.baseUrl}${path}`,
      },
    } as const;
  }

  return {
    match(pathname, search) {
      switch (pathname) {
        case "/openai/responses":
          return openai("responses", "/responses");
        case "/openai/embeddings":
          return openai("embeddings", "/embeddings");
        case "/v1/ocr":
          return mistral("ocr", "/v1/ocr");
        case "/v1/embeddings":
          return mistral("embeddings", "/v1/embeddings");
      }
      const gemini = GEMINI_PATH.exec(pathname);
      if (gemini === null) return { kind: "unknown" };
      const [, model, method] = gemini as unknown as [
        string,
        string,
        Operation,
      ];
      const vertex = config.vertex;
      if (vertex === null)
        return { kind: "not-configured", provider: "gemini" };
      return {
        kind: "call",
        call: {
          provider: "gemini",
          operation: method,
          model,
          url:
            `${vertex.baseUrl}/${vertex.apiVersion}/projects/${vertex.project}` +
            `/locations/${vertex.location}/publishers/google/models/${model}:${method}` +
            forwardedSearch(method, search),
        },
      };
    },
    async credentials(provider) {
      switch (provider) {
        case "openai":
          if (config.openai === null) throw new Error("openai not configured");
          return config.openai.apiKey;
        case "mistral":
          if (config.mistral === null)
            throw new Error("mistral not configured");
          return config.mistral.apiKey;
        case "gemini":
          if (vertexTokens === null) throw new Error("gemini not configured");
          return vertexTokens.token();
      }
    },
  };
}

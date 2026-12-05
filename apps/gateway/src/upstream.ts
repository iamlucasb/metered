import { type Provider, regionSchema } from "@iamlucasb/metered-protocol";
import type { Config, VertexLocation } from "./config";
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
  /** The region the path's prefix asks for; null without a prefix. */
  readonly region: string | null;
  readonly url: string;
};

export type UpstreamMatch =
  | { readonly kind: "call"; readonly call: UpstreamCall }
  /** A known path whose provider has no credentials in this instance. */
  | { readonly kind: "not-configured"; readonly provider: Provider }
  /** A known path behind a region its provider is not served in (ADR 0037). */
  | {
      readonly kind: "region-not-served";
      readonly provider: Provider;
      readonly region: string;
    }
  | { readonly kind: "unknown" };

/**
 * The gateway's paths and their providers, as the client library builds them:
 * - `/openai/responses`, `/openai/embeddings`: OpenAI, on its base URL;
 * - `/genai/v1beta/models/{model}:generateContent` (and
 *   `:streamGenerateContent`): the Gemini API shape, sent to the same model
 *   on Vertex AI, at the configured project and location;
 * - `/v1/ocr`, `/v1/embeddings`: Mistral.
 * Each may be preceded by a region prefix, `/eu/openai/responses`: the
 * call goes to that region's upstream, or nowhere when the provider is not
 * served there (ADR 0037). Each provider is called with the operator's
 * credentials, as a bearer token.
 */
export type Upstream = {
  match(pathname: string, search: string): UpstreamMatch;
  /** The bearer token for a provider; throws when it cannot be obtained. */
  credentials(provider: Provider): Promise<string>;
};

/** A region prefix: its first segment, and the path after it. */
const REGION_PREFIX = /^\/([^/]+)(\/.*)$/;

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

  /**
   * OpenAI and Mistral have one upstream each, their base URL: a call that
   * asks for a region is not served (ADR 0037).
   */
  function baseUrlCall(
    provider: "openai" | "mistral",
    operation: Operation,
    path: string,
    region: string | null,
  ): UpstreamMatch {
    const configured = config[provider];
    if (configured === null) return { kind: "not-configured", provider };
    if (region !== null) {
      return { kind: "region-not-served", provider, region };
    }
    return {
      kind: "call",
      call: {
        provider,
        operation,
        model: null,
        region,
        url: `${configured.baseUrl}${path}`,
      },
    };
  }

  /**
   * Gemini goes to Vertex AI, at the location of the call's region, or at
   * `VERTEX_LOCATION` without one: a region missing from the table is not
   * served (ADR 0037).
   */
  function vertexCall(
    model: string,
    method: Operation,
    search: string,
    region: string | null,
  ): UpstreamMatch {
    const vertex = config.vertex;
    if (vertex === null) return { kind: "not-configured", provider: "gemini" };
    let at: VertexLocation | undefined = vertex;
    if (region !== null) {
      at = vertex.regions.get(region);
      if (at === undefined) {
        return { kind: "region-not-served", provider: "gemini", region };
      }
    }
    return {
      kind: "call",
      call: {
        provider: "gemini",
        operation: method,
        model,
        region,
        url:
          `${at.baseUrl}/${vertex.apiVersion}/projects/${vertex.project}` +
          `/locations/${at.location}/publishers/google/models/${model}:${method}` +
          forwardedSearch(method, search),
      },
    };
  }

  /** Where a path, its region prefix taken off, goes for that region. */
  function matchPath(
    pathname: string,
    search: string,
    region: string | null,
  ): UpstreamMatch {
    switch (pathname) {
      case "/openai/responses":
        return baseUrlCall("openai", "responses", "/responses", region);
      case "/openai/embeddings":
        return baseUrlCall("openai", "embeddings", "/embeddings", region);
      case "/v1/ocr":
        return baseUrlCall("mistral", "ocr", "/v1/ocr", region);
      case "/v1/embeddings":
        return baseUrlCall("mistral", "embeddings", "/v1/embeddings", region);
    }
    const gemini = GEMINI_PATH.exec(pathname);
    if (gemini === null) return { kind: "unknown" };
    const [, model, method] = gemini as unknown as [string, string, Operation];
    return vertexCall(model, method, search, region);
  }

  return {
    match(pathname, search) {
      const unprefixed = matchPath(pathname, search, null);
      if (unprefixed.kind !== "unknown") return unprefixed;
      const prefix = REGION_PREFIX.exec(pathname);
      const region = prefix?.[1];
      const rest = prefix?.[2];
      if (
        region === undefined ||
        rest === undefined ||
        !regionSchema.safeParse(region).success
      ) {
        return { kind: "unknown" };
      }
      return matchPath(rest, search, region);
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

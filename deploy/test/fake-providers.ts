import { createHash, createVerify } from "node:crypto";
import { FAKE_USAGE, OUTPUT_MARKER } from "./fake-usage";

// Stack test support (deploy/test/stack-test.ts), never deployed: OpenAI,
// Vertex AI with its OAuth token endpoint, and Mistral, as the gateway
// reaches them through its base URL settings, on the stack's egress
// network. Synthetic answers with realistic usage, compressed when the
// caller accepts gzip, as the providers' servers do. A scenario named in the
// request body (`stack-scenario:<name>`) changes the answer: `no-usage`,
// `rate-limited`, `slow` (silent for `stack-delay:<ms>`, 1.5 s by default),
// `hang` (never answers), `cut` (a stream cut before its end). Every request that reaches it is recorded, headers included, and
// served on GET /records for the test to check what the gateway forwarded
// (DELETE /records clears them). Throwaway keys only, from the environment:
//
//   FAKE_OPENAI_KEY, FAKE_MISTRAL_KEY   the operator keys the gateway must send
//   FAKE_VERTEX_PUBLIC_KEY              the service account's public key (PEM)
//   FAKE_VERTEX_CLIENT_EMAIL            the service account's email
//   FAKE_TOKEN_URI                      the token endpoint's address, as signed

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} missing`);
  return value;
};
const OPENAI_KEY = env("FAKE_OPENAI_KEY");
const MISTRAL_KEY = env("FAKE_MISTRAL_KEY");
const VERTEX_PUBLIC_KEY = env("FAKE_VERTEX_PUBLIC_KEY");
const VERTEX_CLIENT_EMAIL = env("FAKE_VERTEX_CLIENT_EMAIL");
const TOKEN_URI = env("FAKE_TOKEN_URI");

type RecordedRequest = {
  readonly at: string;
  readonly path: string;
  readonly search: string;
  readonly headers: Record<string, string>;
  readonly bodySha256: string;
  /** The answer's body, before compression; null for an answer never finished. */
  readonly responseSha256: string | null;
  /** The caller stopped reading the answer before its end. */
  readonly cancelled: boolean;
};

const records: RecordedRequest[] = [];
const vertexTokens = new Set<string>();
let counter = 0;

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

/** Headers a provider answers with; the gateway relays a few only. */
function providerHeaders(contentType: string): Record<string, string> {
  counter += 1;
  return {
    "content-type": contentType,
    "x-request-id": `req_fake_${counter}`,
    "openai-organization": "org-fake-operator",
    "openai-project": "proj_fake_operator",
    "openai-processing-ms": "42",
    "x-ratelimit-remaining-requests": "99",
    "set-cookie": "fake_session=operator; Path=/",
    server: "fake-providers",
  };
}

function json(
  value: unknown,
  record: Recorder,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  const body = JSON.stringify(value);
  record(sha256(body));
  return new Response(record.gzip ? Bun.gzipSync(body) : body, {
    status,
    headers: {
      ...providerHeaders("application/json"),
      ...(record.gzip && { "content-encoding": "gzip" }),
      ...extra,
    },
  });
}

/**
 * Server-sent events, written with a pause after the first one, so the test
 * sees them arrive as they are sent; `cut` errors the stream after the first
 * event, as a provider whose connection drops.
 */
function sse(
  events: readonly string[],
  record: Recorder,
  cut: boolean,
): Response {
  const encoder = new TextEncoder();
  const all = events.join("");
  if (!cut) record(sha256(all));
  else record(null);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const [first, ...rest] = events;
      controller.enqueue(encoder.encode(first ?? ""));
      await Bun.sleep(800);
      if (cut) {
        controller.error(new Error("cut"));
        return;
      }
      for (const event of rest) controller.enqueue(encoder.encode(event));
      controller.close();
    },
    cancel() {
      record.cancel();
    },
  });
  return new Response(stream, {
    headers: providerHeaders("text/event-stream"),
  });
}

const event = (name: string | null, data: unknown) =>
  `${name === null ? "" : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`;

/** The fields of a request body the fakes read. */
type Body = {
  readonly model?: unknown;
  readonly store?: unknown;
  readonly stream?: unknown;
};

function openaiResponse(body: Body, scenario: string, record: Recorder) {
  const model = `${String(body.model)}-2030-01-01`;
  const u = FAKE_USAGE.openaiResponses;
  const usage =
    scenario === "no-usage"
      ? null
      : {
          input_tokens: u.input,
          input_tokens_details: { cached_tokens: u.cached },
          output_tokens: u.output,
          output_tokens_details: { reasoning_tokens: 1_000 },
          total_tokens: u.input + u.output,
        };
  const response = {
    id: `resp_fake_${counter}`,
    object: "response",
    created_at: 1_893_456_000,
    status: "completed",
    model,
    output: [
      {
        type: "message",
        id: `msg_fake_${counter}`,
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: `{"note":12,"points":["${OUTPUT_MARKER} clear plan."]}`,
            annotations: [],
          },
        ],
      },
    ],
    // OpenAI echoes the request's store, true by default.
    store: body.store ?? true,
    ...(usage !== null && { usage }),
  };
  if (body.stream === true) {
    const inProgress = { ...response, status: "in_progress", usage: null };
    return sse(
      [
        event("response.created", {
          type: "response.created",
          sequence_number: 0,
          response: inProgress,
        }),
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          sequence_number: 1,
          delta: `${OUTPUT_MARKER} `,
        }),
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          sequence_number: 2,
          delta: "a clear plan.",
        }),
        event("response.completed", {
          type: "response.completed",
          sequence_number: 3,
          response,
        }),
      ],
      record,
      scenario === "cut",
    );
  }
  return json(response, record);
}

function geminiResponse(
  model: string,
  method: string,
  sseWanted: boolean,
  scenario: string,
  record: Recorder,
) {
  const u = FAKE_USAGE.gemini;
  const usageMetadata =
    scenario === "no-usage"
      ? undefined
      : {
          promptTokenCount: u.prompt,
          candidatesTokenCount: u.candidates,
          thoughtsTokenCount: u.thoughts,
          totalTokenCount: u.prompt + u.candidates + u.thoughts,
          trafficType: "ON_DEMAND",
        };
  const chunk = (text: string, last: boolean) => ({
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        ...(last && { finishReason: "STOP" }),
      },
    ],
    modelVersion: model,
    responseId: `fake_${counter}`,
    ...(last && usageMetadata !== undefined && { usageMetadata }),
  });
  if (method === "generateContent") {
    return json(chunk(`${OUTPUT_MARKER} transcribed page.`, true), record);
  }
  const chunks = [chunk(`${OUTPUT_MARKER} line one`, false), chunk("", true)];
  if (sseWanted) {
    return sse(
      chunks.map((c) => event(null, c)),
      record,
      scenario === "cut",
    );
  }
  return json(chunks, record);
}

function mistralOcr(body: Body, scenario: string, record: Recorder) {
  const pages = FAKE_USAGE.mistralOcr.pages;
  return json(
    {
      pages: Array.from({ length: pages }, (_, index) => ({
        index,
        markdown: `# ${OUTPUT_MARKER} page ${index + 1}`,
        images: [],
        dimensions: { dpi: 200, height: 2339, width: 1653 },
      })),
      model: body.model,
      document_annotation: null,
      ...(scenario !== "no-usage" && {
        usage_info: { pages_processed: pages, doc_size_bytes: 217_810 },
      }),
    },
    record,
  );
}

function embeddings(body: Body, tokens: number, record: Recorder) {
  return json(
    {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: [0.01, -0.02] }],
      model: body.model,
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    },
    record,
  );
}

/** Keeps the answer's hash; knows whether the caller takes gzip. */
type Recorder = ((responseSha256: string | null) => void) & {
  readonly gzip: boolean;
  cancel(): void;
};

function providerError(status: number, message: string, record: Recorder) {
  return json(
    { error: { message, type: "fake_error", code: String(status) } },
    record,
    status,
  );
}

/** The service account's assertion, checked as Google would: RS256, claims. */
function vertexToken(form: URLSearchParams): Response {
  const assertion = form.get("assertion") ?? "";
  const [header = "", claims = "", signature = ""] = assertion.split(".");
  const verified = createVerify("RSA-SHA256")
    .update(`${header}.${claims}`)
    .verify(VERTEX_PUBLIC_KEY, Buffer.from(signature, "base64url"));
  let payload: { iss?: unknown; aud?: unknown; scope?: unknown } = {};
  try {
    payload = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
  } catch {
    payload = {};
  }
  if (
    form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
    !verified ||
    payload.iss !== VERTEX_CLIENT_EMAIL ||
    payload.aud !== TOKEN_URI ||
    payload.scope !== "https://www.googleapis.com/auth/cloud-platform"
  ) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  const token = `ya29.fake-${vertexTokens.size + 1}`;
  vertexTokens.add(token);
  return Response.json({
    access_token: token,
    expires_in: 3600,
    token_type: "Bearer",
  });
}

const VERTEX_PATH =
  /^\/vertex\/v1beta1\/projects\/([a-z][a-z0-9-]+)\/locations\/eu\/publishers\/google\/models\/([A-Za-z0-9._-]+):(generateContent|streamGenerateContent)$/;

async function provider(request: Request, url: URL): Promise<Response> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const recorded = {
    responseSha256: null as string | null,
    cancelled: false,
  };
  records.push({
    at: new Date().toISOString(),
    path: url.pathname,
    search: url.search,
    headers,
    bodySha256: sha256(bytes),
    get responseSha256() {
      return recorded.responseSha256;
    },
    get cancelled() {
      return recorded.cancelled;
    },
  });
  const record: Recorder = Object.assign(
    (sha: string | null) => {
      recorded.responseSha256 = sha;
    },
    {
      gzip: (request.headers.get("accept-encoding") ?? "").includes("gzip"),
      cancel: () => {
        recorded.cancelled = true;
      },
    },
  );
  const scenario = /stack-scenario:([a-z-]+)/.exec(text)?.[1] ?? "ok";
  let body: Body = {};
  try {
    body = JSON.parse(text) as Body;
  } catch {
    return providerError(400, "Body is not JSON.", record);
  }
  const bearer = request.headers.get("authorization") ?? "";
  if (scenario === "slow") {
    await Bun.sleep(Number(/stack-delay:(\d+)/.exec(text)?.[1] ?? 1_500));
  }
  if (scenario === "hang") await Bun.sleep(60_000);
  if (scenario === "rate-limited") {
    return json(
      { error: { message: "Rate limit reached (fake).", type: "requests" } },
      record,
      429,
      { "retry-after": "2" },
    );
  }

  const vertex = VERTEX_PATH.exec(url.pathname);
  if (vertex !== null) {
    if (!vertexTokens.has(bearer.replace(/^Bearer /, ""))) {
      return providerError(401, "Invalid access token.", record);
    }
    const [, , model = "", method = ""] = vertex;
    const sseWanted = url.searchParams.get("alt") === "sse";
    return geminiResponse(model, method, sseWanted, scenario, record);
  }
  switch (url.pathname) {
    case "/openai/v1/responses":
    case "/openai/v1/embeddings":
      if (bearer !== `Bearer ${OPENAI_KEY}`) {
        return providerError(401, "Incorrect API key provided.", record);
      }
      return url.pathname.endsWith("/responses")
        ? openaiResponse(body, scenario, record)
        : embeddings(body, FAKE_USAGE.openaiEmbeddings.input, record);
    case "/mistral/v1/ocr":
    case "/mistral/v1/embeddings":
      if (bearer !== `Bearer ${MISTRAL_KEY}`) {
        return providerError(401, "Unauthorized.", record);
      }
      return url.pathname.endsWith("/ocr")
        ? mistralOcr(body, scenario, record)
        : embeddings(body, FAKE_USAGE.mistralEmbeddings.input, record);
  }
  return providerError(404, "No such route on the fake provider.", record);
}

const server = Bun.serve({
  port: 8080,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/records") {
      if (request.method === "DELETE") records.length = 0;
      return Response.json(records);
    }
    if (request.method !== "POST") {
      return new Response("not found", { status: 404 });
    }
    if (url.pathname === "/token") {
      return vertexToken(new URLSearchParams(await request.text()));
    }
    return provider(request, url);
  },
});

console.log(
  JSON.stringify({ msg: "fake providers started", port: server.port }),
);

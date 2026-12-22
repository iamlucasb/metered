import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AppKeyLimits,
  DEFAULT_APP_KEY_LIMITS,
  INTERNAL_USAGE_REF,
  type MeteredErrorType,
  readBalanceHeaders,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chunkedResponse,
  eventually,
  fixture,
  PROVIDER_KEYS,
  startGateway,
  TEST_CLIENT_STATE,
  type TestGateway,
  VERTEX_ACCESS_TOKEN,
} from "./testing/harness";
import {
  expectMeteredError,
  expectNoMeteredErrorHeaders,
} from "./testing/metered-error-assertions";

const REFS = {
  "X-Copy-Ref": "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c",
  "X-Attempt-Ref": "a7d3c5e2f1a0b9cc8f2b6d4a1e94f0b9",
};
const REQUEST_MARKER = "SYNTHETIC-PROMPT-MARKER";
const OUTPUT_MARKER = "SYNTHETIC-OUTPUT-MARKER";
const responsesRequest = JSON.stringify({
  model: "example-openai-text-model",
  store: false,
  reasoning: { effort: "high" },
  input: `${REQUEST_MARKER} synthetic copy.`,
});

function jsonResponse(name: string, status = 200): Response {
  return new Response(fixture(name), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function bytesOf(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer());
}

let gateway: TestGateway;

beforeEach(() => {
  gateway = startGateway();
});

afterEach(() => {
  gateway.stop();
});

/** The usage records, once `count` are written and no call is in flight. */
async function recordsOnceWritten(count = 1) {
  await eventually(() => {
    const records = gateway.store.usageRecords();
    return (
      records.length >= count &&
      records.every((record) => record.outcome !== "started")
    );
  });
  return gateway.store.usageRecords();
}

describe("app key", () => {
  it.each([
    ["missing", { auth: null }],
    ["wrong", { headers: { authorization: `Bearer mtr_${"x".repeat(43)}` } }],
  ] as const)(
    "refuses a %s key with 401, forwarding nothing",
    async (_case, init) => {
      const response = await gateway.post("/openai/responses", {
        ...init,
        headers: { ...REFS, ...("headers" in init ? init.headers : {}) },
        auth: "auth" in init ? init.auth : null,
      });
      expect(
        await expectMeteredError(
          response,
          gateway.logs,
          401,
          "invalid_app_key",
        ),
      ).toEqual({
        error: {
          type: "invalid_app_key",
          message: "Missing or invalid app key.",
        },
      });
      expect(gateway.provider.received).toHaveLength(0);
    },
  );

  it("refuses a revoked key", async () => {
    const [listed] = gateway.store.listAppKeys();
    gateway.store.revokeAppKey(listed?.id ?? 0);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(401);
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("never logs the key it refuses", async () => {
    const wrong = `mtr_${"y".repeat(43)}`;
    await gateway.post("/openai/responses", {
      auth: null,
      headers: { authorization: `Bearer ${wrong}` },
    });
    expect(JSON.stringify(gateway.logs)).not.toContain(wrong);
  });
});

describe("usage refs", () => {
  it("refuses a malformed ref with 400, forwarding nothing", async () => {
    const response = await gateway.post("/openai/responses", {
      headers: { ...REFS, "X-Copy-Ref": "learner name.pdf" },
    });
    expect(
      await expectMeteredError(
        response,
        gateway.logs,
        400,
        "invalid_usage_ref",
      ),
    ).toEqual({
      error: { type: "invalid_usage_ref", message: "malformed X-Copy-Ref" },
    });
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("refuses a lone ref with 400", async () => {
    const response = await gateway.post("/openai/responses", {
      headers: { "X-Copy-Ref": REFS["X-Copy-Ref"] },
    });
    expect(response.status).toBe(400);
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("meters a call without refs under the internal ref", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      body: responsesRequest,
    });
    expect(response.status).toBe(200);
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      copyRef: INTERNAL_USAGE_REF,
      attemptRef: INTERNAL_USAGE_REF,
    });
  });

  it("does not send the refs to the provider", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    await gateway.post("/openai/responses", { headers: REFS });
    const [received] = gateway.provider.received;
    expect(received?.headers.get("x-copy-ref")).toBeNull();
    expect(received?.headers.get("x-attempt-ref")).toBeNull();
  });
});

describe("OpenAI Responses", () => {
  it("relays the request unchanged, with the operator's key instead of the app's", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    await gateway.post("/openai/responses", {
      body: responsesRequest,
      headers: { ...REFS, "openai-beta": "sample" },
    });
    const [received] = gateway.provider.received;
    expect(received?.method).toBe("POST");
    expect(received?.path).toBe("/openai-upstream/v1/responses");
    expect(received?.headers.get("authorization")).toBe(
      `Bearer ${PROVIDER_KEYS.openai}`,
    );
    expect(received?.headers.get("openai-beta")).toBe("sample");
    expect(new TextDecoder().decode(received?.body)).toBe(responsesRequest);
  });

  it("relays the response unchanged", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(200);
    expectNoMeteredErrorHeaders(response);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await bytesOf(response)).toEqual(fixture("openai-responses.json"));
  });

  it("writes a usage record with the counters and the cost in micro-dollars", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    await gateway.post("/openai/responses", { headers: REFS });
    const [record] = await recordsOnceWritten();
    // 1256 uncached × $1/M + 6144 cached × $0.10/M + 950 output × $8/M
    // = 1256 + 614.4 + 7600 µ$ = 9470.4 µ$
    expect(record).toMatchObject({
      app: "sample-app",
      copyRef: REFS["X-Copy-Ref"],
      attemptRef: REFS["X-Attempt-Ref"],
      provider: "openai",
      operation: "responses",
      model: "example-openai-text-model-2030-01-01",
      status: 200,
      outcome: "completed",
      usage: {
        inputTokens: 7400,
        cachedInputTokens: 6144,
        cacheWriteTokens: 0,
        outputTokens: 950,
        units: 0,
      },
      costMicroUsd: 9470,
      priceListVersion: "test-2030-01-01",
    });
  });
});

describe("OpenAI's prompt cache writes", () => {
  it("meters the tokens written to the cache at their own price", async () => {
    gateway.provider.respond = () =>
      jsonResponse("openai-responses-cache-write.json");
    await gateway.post("/openai/responses", { headers: REFS });
    const [record] = await recordsOnceWritten();
    // Of 12000 input tokens: 1000 uncached × $1/M + 4000 cached × $0.10/M
    // + 7000 written × $1.25/M, then 950 output × $8/M
    // = 1000 + 400 + 8750 + 7600 µ$
    expect(record).toMatchObject({
      usage: {
        inputTokens: 12_000,
        cachedInputTokens: 4000,
        cacheWriteTokens: 7000,
        outputTokens: 950,
      },
      costMicroUsd: 17_750,
    });
  });

  it("reads the usage when both cache counters are null", async () => {
    gateway.provider.respond = () =>
      Response.json({
        model: "example-openai-text-model",
        usage: {
          input_tokens: 1000,
          input_tokens_details: {
            cached_tokens: null,
            cache_write_tokens: null,
          },
          output_tokens: 100,
        },
      });
    await gateway.post("/openai/responses", { headers: REFS });
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      usage: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
      },
      costMicroUsd: 1800,
    });
  });
});

describe("OpenAI Responses, streamed", () => {
  const sse = { "content-type": "text/event-stream; charset=utf-8" };

  it("relays the stream byte for byte, events split across chunks", async () => {
    const stream = fixture("openai-responses-stream.sse");
    gateway.provider.respond = () =>
      chunkedResponse(stream, { size: 37, headers: sse });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.headers.get("content-type")).toBe(sse["content-type"]);
    expect(await bytesOf(response)).toEqual(stream);
  });

  it("reads the usage from the completed event", async () => {
    gateway.provider.respond = () =>
      chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 64,
        headers: sse,
      });
    await (await gateway.post("/openai/responses", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    // 1024 uncached × $1/M + 1024 cached × $0.10/M + 300 × $8/M
    // = 1024 + 102.4 + 2400 µ$
    expect(record).toMatchObject({
      model: "example-openai-text-model-2030-01-01",
      usage: { inputTokens: 2048, cachedInputTokens: 1024, outputTokens: 300 },
      costMicroUsd: 3526,
      outcome: "completed",
    });
  });

  it("meters an incomplete response from its usage", async () => {
    const incomplete = Buffer.from(
      [
        'event: response.created\ndata: {"type":"response.created","response":{"model":"example-openai-text-model","usage":null}}\n\n',
        'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"model":"example-openai-text-model","status":"incomplete","usage":{"input_tokens":100,"output_tokens":1000}}}\n\n',
      ].join(""),
    );
    gateway.provider.respond = () =>
      chunkedResponse(incomplete, { size: 1000, headers: sse });
    await (await gateway.post("/openai/responses", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    // 100 × $1/M + 1000 × $8/M
    expect(record).toMatchObject({
      usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 1000 },
      costMicroUsd: 8100,
    });
  });

  it("relays each chunk as it comes, without waiting for the end", async () => {
    const stream = fixture("openai-responses-stream.sse");
    let sent = 0;
    gateway.provider.respond = () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            if (sent === 0) {
              controller.enqueue(stream.subarray(0, 100));
              sent = 1;
              return;
            }
            // Holds the rest until the first chunk reached the app.
            await eventually(() => sent === 2, 2000);
            controller.enqueue(stream.subarray(100));
            controller.close();
          },
        }),
        { headers: sse },
      );
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(first?.value?.byteLength).toBe(100);
    sent = 2;
    await reader?.cancel();
  });
});

describe("OpenAI embeddings", () => {
  it("relays to the embeddings endpoint and meters the input tokens", async () => {
    gateway.provider.respond = () => jsonResponse("openai-embeddings.json");
    const response = await gateway.post("/openai/embeddings", {
      headers: REFS,
    });
    expect(await bytesOf(response)).toEqual(fixture("openai-embeddings.json"));
    expect(gateway.provider.received[0]?.path).toBe(
      "/openai-upstream/v1/embeddings",
    );
    const [record] = await recordsOnceWritten();
    // 9 × $0.01/M = 0.09 µ$
    expect(record).toMatchObject({
      operation: "embeddings",
      model: "example-openai-embedding-model",
      usage: { inputTokens: 9, outputTokens: 0 },
      costMicroUsd: 0,
    });
  });
});

describe("Gemini on Vertex AI", () => {
  const path =
    "/genai/v1beta/models/example-gemini-vision-model:generateContent";

  it("sends the Gemini API call to the same model on Vertex AI, with an OAuth token", async () => {
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
    const body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: REQUEST_MARKER }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
    });
    await gateway.post(path, { auth: "goog", headers: REFS, body });
    const [received] = gateway.provider.received;
    expect(received?.path).toBe(
      "/vertex-upstream/v1beta1/projects/sample-project/locations/eu/publishers/google/models/example-gemini-vision-model:generateContent",
    );
    expect(received?.headers.get("authorization")).toBe(
      `Bearer ${VERTEX_ACCESS_TOKEN}`,
    );
    expect(received?.headers.get("x-goog-api-key")).toBeNull();
    expect(new TextDecoder().decode(received?.body)).toBe(body);
  });

  it("relays the response unchanged and meters thoughts as output", async () => {
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
    const response = await gateway.post(path, {
      auth: "goog",
      headers: REFS,
    });
    expect(await bytesOf(response)).toEqual(
      fixture("gemini-generate-content.json"),
    );
    const [record] = await recordsOnceWritten();
    // 1497 × $0.50/M + (179 + 320) × $3/M = 748.5 + 1497 µ$ = 2245.5 µ$
    expect(record).toMatchObject({
      provider: "gemini",
      operation: "generateContent",
      model: "example-gemini-vision-model",
      usage: { inputTokens: 1497, outputTokens: 499 },
      costMicroUsd: 2246,
    });
  });

  it("reads a null counter as none, but a null prompt count as an unknown usage", async () => {
    const others = {
      candidatesTokenCount: 100,
      cachedContentTokenCount: null,
      thoughtsTokenCount: null,
      toolUsePromptTokenCount: null,
    };
    const counters = [
      { ...others, promptTokenCount: 1000 },
      { ...others, promptTokenCount: 1000, candidatesTokenCount: null },
      { ...others, promptTokenCount: null },
    ];
    for (const usageMetadata of counters) {
      gateway.provider.respond = () => Response.json({ usageMetadata });
      await (await gateway.post(path, { auth: "goog", headers: REFS })).text();
    }
    // 1000 × $0.50/M + 100 × $3/M = 500 + 300 µ$
    expect(
      (await recordsOnceWritten(3)).map((r) => [
        r.usageUnknown,
        r.usage.inputTokens,
        r.usage.outputTokens,
        r.costMicroUsd,
      ]),
    ).toEqual([
      [false, 1000, 100, 800],
      [false, 1000, 0, 500],
      [true, 0, 0, null],
    ]);
  });

  it("asks Google for a token once, and reuses it", async () => {
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
    await (await gateway.post(path, { auth: "goog", headers: REFS })).text();
    await (await gateway.post(path, { auth: "goog", headers: REFS })).text();
    expect(gateway.provider.received).toHaveLength(2);
    expect(gateway.provider.tokenRequests).toBe(1);
  });

  it("relays a server-sent events stream and meters its last usage", async () => {
    const stream = fixture("gemini-stream.sse");
    gateway.provider.respond = () =>
      chunkedResponse(stream, {
        size: 50,
        headers: { "content-type": "text/event-stream" },
      });
    const response = await gateway.post(
      "/genai/v1beta/models/example-gemini-vision-model:streamGenerateContent?alt=sse",
      { auth: "goog", headers: REFS },
    );
    expect(await bytesOf(response)).toEqual(stream);
    expect(gateway.provider.received[0]?.path).toBe(
      "/vertex-upstream/v1beta1/projects/sample-project/locations/eu/publishers/google/models/example-gemini-vision-model:streamGenerateContent?alt=sse",
    );
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      operation: "streamGenerateContent",
      usage: { inputTokens: 1497, outputTokens: 499 },
      costMicroUsd: 2246,
    });
  });

  it("meters a stream sent as one JSON array, without alt=sse", async () => {
    const chunks = fixture("gemini-stream.sse")
      .toString("utf8")
      .split("\r\n\r\n")
      .filter((event) => event !== "")
      .map((event) => event.slice("data: ".length));
    const array = Buffer.from(`[${chunks.join(",\r\n")}]`);
    gateway.provider.respond = () =>
      chunkedResponse(array, {
        size: 30,
        headers: { "content-type": "application/json; charset=UTF-8" },
      });
    const response = await gateway.post(
      "/genai/v1beta/models/example-gemini-vision-model:streamGenerateContent",
      { auth: "goog", headers: REFS },
    );
    expect(await bytesOf(response)).toEqual(array);
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      usage: { inputTokens: 1497, outputTokens: 499 },
    });
  });

  it("refuses an API key put in the query, without logging it", async () => {
    const response = await gateway.post(`${path}?key=${gateway.key}`, {
      headers: REFS,
    });
    await expectMeteredError(response, gateway.logs, 400, "unsupported_query");
    expect(gateway.provider.received).toHaveLength(0);
    expect(JSON.stringify(gateway.logs)).not.toContain(gateway.key);
  });

  it("refuses a model name that could change the address", async () => {
    const response = await gateway.post(
      "/genai/v1beta/models/..%2Fsecret:generateContent",
      { auth: "goog", headers: REFS },
    );
    await expectMeteredError(response, gateway.logs, 404, "unknown_route");
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("relays a Vertex AI error unchanged", async () => {
    gateway.provider.respond = () => jsonResponse("gemini-error.json", 400);
    const response = await gateway.post(path, {
      auth: "goog",
      headers: REFS,
    });
    expect(response.status).toBe(400);
    expectNoMeteredErrorHeaders(response);
    expect(await bytesOf(response)).toEqual(fixture("gemini-error.json"));
  });
});

describe("regions", () => {
  const geminiPath =
    "/genai/v1beta/models/example-gemini-vision-model:generateContent";
  const vertexPath = (location: string) =>
    `/vertex-upstream/v1beta1/projects/sample-project/locations/${location}/publishers/google/models/example-gemini-vision-model:generateContent`;

  function restartWith(env: Record<string, string>): void {
    gateway.stop();
    gateway = startGateway({ env });
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
  }

  it("sends a call with the eu prefix to the EU location of the region table, and one without a prefix to VERTEX_LOCATION", async () => {
    restartWith({
      VERTEX_LOCATION: "us-central1",
      VERTEX_REGION_LOCATIONS: "eu=europe-west4",
    });
    const eu = await gateway.post(`/eu${geminiPath}`, {
      auth: "goog",
      headers: REFS,
    });
    expect(await bytesOf(eu)).toEqual(fixture("gemini-generate-content.json"));
    await (
      await gateway.post(geminiPath, { auth: "goog", headers: REFS })
    ).text();
    expect(gateway.provider.received.map((request) => request.path)).toEqual([
      vertexPath("europe-west4"),
      vertexPath("us-central1"),
    ]);
    const records = await recordsOnceWritten(2);
    expect(records[0]).toMatchObject({
      provider: "gemini",
      operation: "generateContent",
      model: "example-gemini-vision-model",
      costMicroUsd: 2246,
    });
  });

  it("serves the eu region at VERTEX_LOCATION, in the EU, without a region table", async () => {
    restartWith({ VERTEX_LOCATION: "europe-west1" });
    await (
      await gateway.post(
        "/eu/genai/v1/models/example-gemini-vision-model:streamGenerateContent?alt=sse",
        { auth: "goog", headers: REFS },
      )
    ).text();
    expect(gateway.provider.received[0]?.path).toBe(
      "/vertex-upstream/v1beta1/projects/sample-project/locations/europe-west1/publishers/google/models/example-gemini-vision-model:streamGenerateContent?alt=sse",
    );
  });

  it("refuses the eu prefix with 400 region_not_served when VERTEX_LOCATION is outside the EU and no table is set, sending nothing", async () => {
    restartWith({ VERTEX_LOCATION: "us-central1" });
    const response = await gateway.post(`/eu${geminiPath}`, {
      auth: "goog",
      headers: REFS,
    });
    await expectMeteredError(response, gateway.logs, 400, "region_not_served");
    expect(gateway.provider.received).toHaveLength(0);
    expect(gateway.provider.tokenRequests).toBe(0);
    expect(gateway.store.usageRecords()).toHaveLength(0);
  });

  it.each([
    ["a region missing from the table", `/us${geminiPath}`],
    ["OpenAI Responses, with no regional upstream", "/eu/openai/responses"],
    ["OpenAI embeddings", "/eu/openai/embeddings"],
    ["Mistral OCR, with no regional upstream", "/eu/v1/ocr"],
    ["Mistral embeddings", "/eu/v1/embeddings"],
    ["an unknown region label", "/mars/openai/responses"],
  ])(
    "refuses %s with 400 region_not_served, sending nothing",
    async (_, path) => {
      const response = await gateway.post(path, {
        headers: REFS,
        body: '{"model":"example-openai-text-model"}',
      });
      await expectMeteredError(
        response,
        gateway.logs,
        400,
        "region_not_served",
      );
      expect(gateway.provider.received).toHaveLength(0);
      expect(gateway.store.usageRecords()).toHaveLength(0);
    },
  );

  it("answers 503 provider_not_configured, not region_not_served, for a region of a provider without credentials", async () => {
    restartWith({ GOOGLE_SERVICE_ACCOUNT_JSON: "" });
    const response = await gateway.post(`/eu${geminiPath}`, {
      auth: "goog",
      headers: REFS,
    });
    await expectMeteredError(
      response,
      gateway.logs,
      503,
      "provider_not_configured",
    );
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("answers 404 on a first segment that is not a region label, and on a region prefix before a path that is not a route", async () => {
    for (const path of [
      "/EU/openai/responses",
      "/e/openai/responses",
      "/1x/openai/responses",
      "/eu/openai/files",
      "/eu/eu/openai/responses",
    ]) {
      const response = await gateway.post(path, { headers: REFS });
      await expectMeteredError(response, gateway.logs, 404, "unknown_route");
    }
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("logs the region label of a call and of a refusal, never any content", async () => {
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
    const body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: REQUEST_MARKER }] }],
    });
    await (
      await gateway.post(`/eu${geminiPath}`, {
        auth: "goog",
        headers: REFS,
        body,
      })
    ).text();
    await (
      await gateway.post("/eu/openai/responses", {
        headers: REFS,
        body: responsesRequest,
      })
    ).text();
    await recordsOnceWritten();
    expect(gateway.logs).toContainEqual(
      expect.objectContaining({
        msg: "call",
        provider: "gemini",
        region: "eu",
      }),
    );
    expect(gateway.logs).toContainEqual(
      expect.objectContaining({
        msg: "call refused",
        reason: "region_not_served",
        provider: "openai",
        region: "eu",
      }),
    );
    const logs = JSON.stringify(gateway.logs);
    for (const secret of [REQUEST_MARKER, OUTPUT_MARKER, gateway.key]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe("Mistral", () => {
  it("relays OCR unchanged and meters the pages", async () => {
    gateway.provider.respond = () => jsonResponse("mistral-ocr.json");
    const body = JSON.stringify({
      model: "example-mistral-ocr-model",
      document: {
        type: "image_url",
        image_url: `data:image/jpeg;base64,${btoa(REQUEST_MARKER)}`,
      },
      include_blocks: true,
    });
    const response = await gateway.post("/v1/ocr", { headers: REFS, body });
    expect(await bytesOf(response)).toEqual(fixture("mistral-ocr.json"));
    const [received] = gateway.provider.received;
    expect(received?.path).toBe("/mistral-upstream/v1/ocr");
    expect(received?.headers.get("authorization")).toBe(
      `Bearer ${PROVIDER_KEYS.mistral}`,
    );
    expect(new TextDecoder().decode(received?.body)).toBe(body);
    const [record] = await recordsOnceWritten();
    // 2 pages × $0.001
    expect(record).toMatchObject({
      provider: "mistral",
      operation: "ocr",
      model: "example-mistral-ocr-model",
      usage: { units: 2 },
      costMicroUsd: 2000,
    });
  });

  it("relays embeddings and meters the input tokens", async () => {
    gateway.provider.respond = () => jsonResponse("mistral-embeddings.json");
    const response = await gateway.post("/v1/embeddings", { headers: REFS });
    expect(await bytesOf(response)).toEqual(fixture("mistral-embeddings.json"));
    expect(gateway.provider.received[0]?.path).toBe(
      "/mistral-upstream/v1/embeddings",
    );
    const [record] = await recordsOnceWritten();
    // 12 × $0.10/M = 1.2 µ$
    expect(record).toMatchObject({
      operation: "embeddings",
      usage: { inputTokens: 12 },
      costMicroUsd: 1,
    });
  });
});

describe("provider errors", () => {
  it("relays the status and body of an error, and records the call at no cost", async () => {
    gateway.provider.respond = () =>
      jsonResponse("openai-error-rate-limit.json", 429);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(429);
    expectNoMeteredErrorHeaders(response);
    expect(await bytesOf(response)).toEqual(
      fixture("openai-error-rate-limit.json"),
    );
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      status: 429,
      outcome: "completed",
      costMicroUsd: 0,
    });
  });

  it("answers 502 when the provider cannot be reached", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MISTRAL_BASE_URL: "http://127.0.0.1:9" },
    });
    const response = await gateway.post("/v1/ocr", { headers: REFS });
    expect(
      await expectMeteredError(
        response,
        gateway.logs,
        502,
        "provider_unreachable",
      ),
    ).toMatchObject({
      error: { type: "provider_unreachable" },
    });
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ status: 502, outcome: "upstream_error" });
  });

  it("answers 503 for a provider without credentials", async () => {
    gateway.stop();
    gateway = startGateway({ env: { MISTRAL_API_KEY: "" } });
    const response = await gateway.post("/v1/ocr", { headers: REFS });
    await expectMeteredError(
      response,
      gateway.logs,
      503,
      "provider_not_configured",
    );
  });
});

describe("timeouts and aborts", () => {
  it("answers 504 when the provider does not answer in time, and cancels it", async () => {
    gateway.stop();
    gateway = startGateway({ env: { UPSTREAM_TIMEOUT_MS: "200" } });
    gateway.provider.respond = async (request) => {
      await request.aborted;
      return new Response("too late");
    };
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(
      await expectMeteredError(response, gateway.logs, 504, "provider_timeout"),
    ).toMatchObject({
      error: { type: "provider_timeout" },
    });
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ status: 504, outcome: "timeout" });
  });

  it("leaves the provider's silence to its own timeout, not to fetch's", async () => {
    // Bun's fetch gives up after 360 s of silence unless told not to: too
    // long to wait for here, so the option is what is checked.
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      gateway.provider.respond = () => jsonResponse("openai-responses.json");
      await gateway.post("/openai/responses", { headers: REFS });
      const toProvider = fetched.mock.calls.filter(([url]) =>
        String(url).startsWith(gateway.provider.url),
      );
      expect(toProvider).toHaveLength(1);
      expect(toProvider[0]?.[1]).toMatchObject({ timeout: false });
    } finally {
      fetched.mockRestore();
    }
  });

  it("cuts a stream that outlasts the timeout, and records it", async () => {
    gateway.stop();
    gateway = startGateway({ env: { UPSTREAM_TIMEOUT_MS: "300" } });
    gateway.provider.respond = () =>
      chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 40,
        delayMs: 100,
        headers: { "content-type": "text/event-stream" },
      });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ status: 200, outcome: "timeout" });
    expect(gateway.logs).toContainEqual({
      level: "warn",
      msg: "provider stream cut",
      provider: "openai",
      operation: "responses",
      outcome: "timeout",
    });
  });

  it("cancels the provider call when the app goes away", async () => {
    let upstreamAborted = false;
    gateway.provider.respond = (request) => {
      request.aborted.then(() => {
        upstreamAborted = true;
      });
      return chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 40,
        delayMs: 100,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const app = new AbortController();
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      signal: app.signal,
    });
    await response.body?.getReader().read();
    app.abort();
    await eventually(() => upstreamAborted);
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ outcome: "aborted" });
  });
});

describe("limits", () => {
  it("refuses a body over the cap with 413, forwarding nothing", async () => {
    gateway.stop();
    gateway = startGateway({ env: { MAX_BODY_BYTES: "1024" } });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: "x".repeat(2048),
    });
    await expectMeteredError(response, gateway.logs, 413, "request_too_large");
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("refuses a call over the concurrency limit of a key with 429", async () => {
    gateway.stop();
    gateway = startGateway({ env: { MAX_CONCURRENT_CALLS_PER_KEY: "1" } });
    let release = () => {};
    gateway.provider.respond = () =>
      new Promise((resolve) => {
        release = () => resolve(jsonResponse("openai-responses.json"));
      });
    const first = gateway.post("/openai/responses", { headers: REFS });
    await eventually(() => gateway.provider.received.length === 1);
    const second = await gateway.post("/openai/responses", { headers: REFS });
    await expectMeteredError(
      second,
      gateway.logs,
      429,
      "too_many_concurrent_calls",
    );
    release();
    expect((await first).status).toBe(200);
  });

  /** A request of about `size` bytes naming a priced model. */
  const requestOf = (size: number) =>
    JSON.stringify({
      model: "example-openai-text-model",
      store: false,
      input: "x".repeat(size - 70),
    });

  it("refuses a call whose body would pass the bytes in flight of the whole gateway with 429, forwarding nothing, and frees them when the calls end", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MAX_BODY_BYTES: "4096", MAX_BYTES_IN_FLIGHT: "6000" },
    });
    let release = () => {};
    gateway.provider.respond = () =>
      new Promise((resolve) => {
        release = () => resolve(jsonResponse("openai-responses.json"));
      });
    const first = gateway.post("/openai/responses", {
      headers: REFS,
      body: requestOf(3000),
    });
    await eventually(() => gateway.provider.received.length === 1);
    const second = await gateway.post("/openai/responses", {
      headers: REFS,
      body: requestOf(3500),
    });
    expect(
      await expectMeteredError(
        second,
        gateway.logs,
        429,
        "too_many_concurrent_calls",
      ),
    ).toEqual({
      error: {
        type: "too_many_concurrent_calls",
        message: "Too many bytes in flight on the gateway.",
      },
    });
    expect(gateway.provider.received).toHaveLength(1);
    release();
    await (await first).text();
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const third = await gateway.post("/openai/responses", {
      headers: REFS,
      body: requestOf(3500),
    });
    expect(third.status).toBe(200);
  });

  /** The recorded stream, after one event of about `size` bytes. */
  const streamWithEventOf = (size: number) =>
    Buffer.concat([
      Buffer.from(
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: "x".repeat(size - 100),
        })}\n\n`,
      ),
      fixture("openai-responses-stream.sse"),
    ]);

  it.each([
    ["in small chunks", 64],
    ["in one chunk", 8192],
  ])(
    "stops reading the usage of a stream at an event larger than MAX_BODY_BYTES, sent %s: relayed unchanged, at an unknown cost, never 0",
    async (_case, size) => {
      gateway.stop();
      gateway = startGateway({ env: { MAX_BODY_BYTES: "2048" } });
      const stream = streamWithEventOf(3000);
      gateway.provider.respond = () =>
        chunkedResponse(stream, {
          size,
          headers: { "content-type": "text/event-stream" },
        });
      const response = await gateway.post("/openai/responses", {
        headers: REFS,
      });
      expect(await bytesOf(response)).toEqual(stream);
      const [record] = await recordsOnceWritten();
      expect(record).toMatchObject({
        outcome: "completed",
        usageUnknown: true,
        costMicroUsd: null,
      });
    },
  );

  it("stops reading the usage of a stream whose event in progress has no room in the bytes in flight, at an unknown cost", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MAX_BODY_BYTES: "4096", MAX_BYTES_IN_FLIGHT: "4096" },
    });
    const stream = streamWithEventOf(1500);
    gateway.provider.respond = () =>
      chunkedResponse(stream, {
        size: 64,
        headers: { "content-type": "text/event-stream" },
      });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: requestOf(3000),
    });
    expect(await bytesOf(response)).toEqual(stream);
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ usageUnknown: true, costMicroUsd: null });
  });

  it("reads the usage of a stream whose events fit, the bytes in flight given back as each event is read", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MAX_BODY_BYTES: "2048", MAX_BYTES_IN_FLIGHT: "2048" },
    });
    // 2 151 bytes in all, 630 at most in one event.
    gateway.provider.respond = () =>
      chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 64,
        headers: { "content-type": "text/event-stream" },
      });
    await (await gateway.post("/openai/responses", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ usageUnknown: false });
    expect(record?.costMicroUsd).not.toBeNull();
  });

  it("records a JSON response it has no room to keep at an unknown cost, never 0", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MAX_BODY_BYTES: "2048", MAX_BYTES_IN_FLIGHT: "2048" },
    });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: requestOf(1000),
    });
    expect(await bytesOf(response)).toEqual(fixture("openai-responses.json"));
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      outcome: "completed",
      usageUnknown: true,
      costMicroUsd: null,
    });
  });
});

describe("app key limits", () => {
  const gemini =
    "/genai/v1beta/models/example-gemini-vision-model:generateContent";

  function keyId(): number {
    return gateway.store.listAppKeys()[0]?.id ?? 0;
  }

  function limit(limits: Partial<AppKeyLimits>): void {
    gateway.store.setAppKeyLimits(keyId(), {
      ...DEFAULT_APP_KEY_LIMITS,
      ...limits,
    });
  }

  function pastCall(at: Date, costMicroUsd: number | null) {
    gateway.store.recordUsage({
      at: at.toISOString(),
      app: "sample-app",
      keyId: keyId(),
      copyRef: REFS["X-Copy-Ref"],
      attemptRef: REFS["X-Attempt-Ref"],
      provider: "openai",
      operation: "responses",
      model: "example-openai-text-model",
      status: 200,
      outcome: "completed",
      durationMs: 10,
      usage: {
        inputTokens: 1,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1,
        units: 0,
      },
      usageUnknown: costMicroUsd === null,
      costMicroUsd,
      priceListVersion: "test-2030-01-01",
    });
  }

  it("refuses an operation the key may not call with 403, forwarding nothing", async () => {
    limit({ operations: ["openai/embeddings"] });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(
      await expectMeteredError(
        response,
        gateway.logs,
        403,
        "operation_not_allowed",
      ),
    ).toEqual({
      error: {
        type: "operation_not_allowed",
        message: "This app key may not call this operation.",
      },
    });
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("refuses a model the key may not use, named in the body or in a Gemini path", async () => {
    limit({ models: ["openai/example-openai-embedding-model"] });
    for (const response of [
      await gateway.post("/openai/responses", { headers: REFS }),
      await gateway.post(gemini, { auth: "goog", headers: REFS }),
    ]) {
      expect(
        await expectMeteredError(
          response,
          gateway.logs,
          403,
          "model_not_allowed",
        ),
      ).toEqual({
        error: {
          type: "model_not_allowed",
          message: "This app key may not use this model.",
        },
      });
    }
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("relays a model on the key's list", async () => {
    limit({
      operations: ["openai/responses"],
      models: ["openai/example-openai-text-model"],
    });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(200);
  });

  it("refuses a model without a price, unless the key allows unpriced models", async () => {
    const unpriced = JSON.stringify({ model: "example-unpriced-model" });
    const refused = await gateway.post("/openai/responses", {
      headers: REFS,
      body: unpriced,
    });
    expect(
      await expectMeteredError(refused, gateway.logs, 403, "model_not_priced"),
    ).toEqual({
      error: {
        type: "model_not_priced",
        message: "The gateway has no price for this model.",
      },
    });
    const geminiUnpriced = await gateway.post(
      "/genai/v1beta/models/example-unpriced-model:generateContent",
      { auth: "goog", headers: REFS },
    );
    expect(geminiUnpriced.status).toBe(403);
    expect(gateway.provider.received).toHaveLength(0);

    limit({ allowUnpricedModels: true });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const relayed = await gateway.post("/openai/responses", {
      headers: REFS,
      body: unpriced,
    });
    expect(relayed.status).toBe(200);
  });

  it("refuses a body that names no model with 400", async () => {
    const response = await gateway.post("/v1/embeddings", {
      headers: REFS,
      body: JSON.stringify({ input: ["synthetic"] }),
    });
    expect(
      await expectMeteredError(response, gateway.logs, 400, "missing_model"),
    ).toEqual({
      error: {
        type: "missing_model",
        message: "The body must name the model.",
      },
    });
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("refuses a call that would pass the day's safety cap with 429, a call of unknown cost counted at the reserved cost, and logs it without content", async () => {
    limit({
      safetyCapPerDayMicroUsd: 10_000,
      reservedCostPerCallMicroUsd: 3_000,
    });
    pastCall(new Date(Date.now() - 60 * 60 * 1000), 4_500);
    pastCall(new Date(Date.now() - 2 * 60 * 60 * 1000), null);
    // Long ago: outside the last 24 hours, inside the last 30 days.
    pastCall(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), 90_000);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: responsesRequest,
    });
    expect(
      await expectMeteredError(
        response,
        gateway.logs,
        429,
        "safety_cap_reached",
      ),
    ).toEqual({
      error: {
        type: "safety_cap_reached",
        message:
          "This app key has reached its safety cap for the last 24 hours.",
      },
    });
    expect(gateway.provider.received).toHaveLength(0);
    expect(gateway.logs).toContainEqual({
      level: "warn",
      msg: "safety cap reached",
      app: "sample-app",
      keyId: keyId(),
      window: "24h",
      requestId: response.headers.get("X-Metered-Request-Id"),
    });
    expect(JSON.stringify(gateway.logs)).not.toContain(REQUEST_MARKER);
    expect(gateway.alerts.read().counts).toEqual([
      {
        kind: "safety_cap_reached",
        app: "sample-app",
        keyId: keyId(),
        window: "24h",
        count: 1,
      },
      { kind: "call_refused", reason: "safety_cap_reached", count: 1 },
    ]);
  });

  it("refuses a call that would pass the 30 days' safety cap", async () => {
    limit({
      safetyCapPerDayMicroUsd: 10_000,
      safetyCapPer30DaysMicroUsd: 50_000,
      reservedCostPerCallMicroUsd: 3_000,
    });
    pastCall(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000), 48_000);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(
      await expectMeteredError(
        response,
        gateway.logs,
        429,
        "safety_cap_reached",
      ),
    ).toEqual({
      error: {
        type: "safety_cap_reached",
        message:
          "This app key has reached its safety cap for the last 30 days.",
      },
    });
  });

  it("counts each call in flight at the reserved cost, and frees it when the call ends", async () => {
    limit({
      safetyCapPerDayMicroUsd: 1_500_000,
      reservedCostPerCallMicroUsd: 1_000_000,
    });
    let release = () => {};
    gateway.provider.respond = () =>
      new Promise((resolve) => {
        release = () => resolve(jsonResponse("openai-responses.json"));
      });
    const first = gateway.post("/openai/responses", { headers: REFS });
    await eventually(() => gateway.provider.received.length === 1);
    const second = await gateway.post("/openai/responses", { headers: REFS });
    expect(second.status).toBe(429);
    release();
    await (await first).text();
    await recordsOnceWritten();
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const third = await gateway.post("/openai/responses", { headers: REFS });
    expect(third.status).toBe(200);
  });

  it("counts a call in flight once at the reserved cost, before and after its started record", async () => {
    limit({
      safetyCapPerDayMicroUsd: 2_500_000,
      reservedCostPerCallMicroUsd: 1_000_000,
    });
    const releases: (() => void)[] = [];
    gateway.provider.respond = () =>
      new Promise((resolve) => {
        releases.push(() => resolve(jsonResponse("openai-responses.json")));
      });
    const first = gateway.post("/openai/responses", { headers: REFS });
    await eventually(() => gateway.provider.received.length === 1);
    const second = gateway.post("/openai/responses", { headers: REFS });
    await eventually(() => gateway.provider.received.length === 2);
    const third = await gateway.post("/openai/responses", { headers: REFS });
    expect(third.status).toBe(429);
    for (const release of releases) release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  it("gives a key without limits of its own the default caps, every operation and every priced model", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    pastCall(new Date(Date.now() - 60 * 60 * 1000), 19_000_000);
    expect(
      (await gateway.post("/openai/responses", { headers: REFS })).status,
    ).toBe(200);
    await recordsOnceWritten();
    pastCall(new Date(Date.now() - 60 * 60 * 1000), 1_000_000);
    expect(
      (await gateway.post("/openai/responses", { headers: REFS })).status,
    ).toBe(429);
  });
});

describe("credits: the client's live balance", () => {
  const sse = { "content-type": "text/event-stream; charset=utf-8" };

  /** A call of the test client's app that ended, at its cost. */
  function ended(
    costMicroUsd: number | null,
    call: { readonly copyRef?: string; readonly status?: number } = {},
  ): void {
    const copyRef = call.copyRef ?? REFS["X-Copy-Ref"];
    gateway.store.recordUsage({
      at: new Date().toISOString(),
      app: "sample-app",
      keyId: gateway.store.listAppKeys()[0]?.id ?? 0,
      copyRef,
      attemptRef:
        copyRef === INTERNAL_USAGE_REF
          ? INTERNAL_USAGE_REF
          : REFS["X-Attempt-Ref"],
      provider: "openai",
      operation: "responses",
      model: "example-openai-text-model",
      status: call.status ?? 200,
      outcome: "completed",
      durationMs: 900,
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        units: 0,
      },
      usageUnknown: costMicroUsd === null,
      costMicroUsd,
      priceListVersion: "test-2030-01-01",
    });
  }

  it("refuses every new call of the client's apps with 402 once its live balance is under the threshold, copy or internal", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    gateway.sendClientState({
      balanceHundredths: 1_000,
      blockingThresholdHundredths: -500,
    });
    // 1 USD at 23 credits a dollar: 2 300 hundredths.
    ended(1_000_000);
    const [held] = gateway.store.clientStates();
    for (const headers of [REFS, {}]) {
      const response = await gateway.post("/openai/responses", { headers });
      expect(
        await expectMeteredError(
          response,
          gateway.logs,
          402,
          "credits_exhausted",
        ),
      ).toEqual({
        error: {
          type: "credits_exhausted",
          message: "The client's credits are under its threshold.",
          balanceHundredths: -1_300,
          thresholdHundredths: -500,
          version: held?.version,
        },
      });
    }
    expect(gateway.provider.received).toHaveLength(0);
    expect(gateway.logs).toContainEqual(
      expect.objectContaining({
        msg: "call refused",
        status: 402,
        reason: "credits_exhausted",
      }),
    );
  });

  it("lowers the live balance and its headers with every call, internal ones included, each copy's calls rounded half up as their debit will be, the rest rounded up", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    gateway.sendClientState({ balanceHundredths: 10_000 });
    // 1 000 µ$ at 23 credits a dollar: 2.3 hundredths, debited as 2; the
    // same for the app's internal calls; two failed calls, never debited,
    // 4.6 rounded up to 5. All together, rounded up once: 10.
    ended(1_000);
    ended(1_000, { copyRef: INTERNAL_USAGE_REF });
    ended(1_000, { status: 500 });
    ended(1_000, { copyRef: INTERNAL_USAGE_REF, status: 429 });
    const response = await gateway.post("/openai/responses");
    expect(readBalanceHeaders(response.headers)).toMatchObject({
      balanceHundredths: 10_000 - 2 - 2 - 5,
    });
  });

  it("keeps the live balance when the state that debits the calls comes: it never bounces back up, and calls ended meanwhile still count", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    gateway.sendClientState({ balanceHundredths: 10_000 });
    // A copy's call and an internal one: 1 150 and 2 300 hundredths.
    ended(500_000);
    ended(1_000_000, { copyRef: INTERNAL_USAGE_REF });
    const before = readBalanceHeaders(
      (await gateway.post("/openai/responses")).headers,
    );
    expect(before?.balanceHundredths).toBe(10_000 - 1_150 - 2_300);
    await recordsOnceWritten(3);
    // The admin reads the calls through the last record, then debits them:
    // the relayed call, 9 470 µ$, is 22 hundredths, half up.
    const debitedThrough = gateway.store.lastUsageId();
    const debits = 1_150 + 2_300 + 22;
    // A call ends after the admin read them, before its state comes.
    ended(100_000, { copyRef: INTERNAL_USAGE_REF });
    gateway.sendClientState({
      balanceHundredths: 10_000 - debits,
      debitedThroughUsageId: debitedThrough,
    });
    const after = readBalanceHeaders(
      (await gateway.post("/openai/responses")).headers,
    );
    expect(after).toMatchObject({
      balanceHundredths: 10_000 - debits - 230,
      version: (before?.version ?? 0) + 1,
    });
  });

  it("refuses a call only once the live balance is strictly under the threshold, whatever the mix of internal and copy calls", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    gateway.sendClientState({
      balanceHundredths: 3_450,
      blockingThresholdHundredths: 0,
    });
    ended(1_000_000, { copyRef: INTERNAL_USAGE_REF });
    ended(500_000);
    // At the threshold, 0: a call passes, here an internal one.
    const atThreshold = await gateway.post("/openai/responses");
    expect(atThreshold.status).toBe(200);
    expect(readBalanceHeaders(atThreshold.headers)).toMatchObject({
      balanceHundredths: 0,
    });
    await recordsOnceWritten(3);
    // The call relayed took it under: both kinds are refused.
    for (const headers of [REFS, {}]) {
      const response = await gateway.post("/openai/responses", { headers });
      await expectMeteredError(
        response,
        gateway.logs,
        402,
        "credits_exhausted",
      );
    }
  });

  it("relays a call while the live balance is at the threshold, not under it", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    gateway.sendClientState({
      balanceHundredths: 2_300,
      blockingThresholdHundredths: 0,
    });
    ended(1_000_000);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(200);
  });

  it("refuses a call once an earlier call of unknown usage took the balance under the threshold", async () => {
    gateway.sendClientState({
      balanceHundredths: 2_000,
      blockingThresholdHundredths: 0,
    });
    // Counted at the key's reserved cost, 1 USD by default.
    ended(null);
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    await expectMeteredError(response, gateway.logs, 402, "credits_exhausted");
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("lets a call in flight finish when the balance falls under the threshold, and refuses the next", async () => {
    const stream = fixture("openai-responses-stream.sse");
    gateway.provider.respond = () =>
      chunkedResponse(stream, { size: 64, delayMs: 20, headers: sse });
    gateway.sendClientState({ balanceHundredths: 1_000 });
    const inFlight = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(inFlight.status).toBe(200);
    // Another call of the client ends meanwhile, past its credits.
    ended(1_000_000);
    const next = await gateway.post("/openai/responses", { headers: REFS });
    await expectMeteredError(next, gateway.logs, 402, "credits_exhausted");
    expect(await bytesOf(inFlight)).toEqual(stream);
    // The call that ended meanwhile, then the one in flight, metered.
    expect((await recordsOnceWritten(2))[1]).toMatchObject({
      costMicroUsd: 3526,
      status: 200,
      outcome: "completed",
    });
  });

  it("refuses with 503 balance_unknown until a state of the app's client arrives", async () => {
    gateway.stop();
    gateway = startGateway({ clientState: false });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const unknown = await gateway.post("/openai/responses", { headers: REFS });
    await expectMeteredError(unknown, gateway.logs, 503, "balance_unknown");
    expect(gateway.provider.received).toHaveLength(0);
    gateway.sendClientState();
    const known = await gateway.post("/openai/responses", { headers: REFS });
    expect(known.status).toBe(200);
  });

  it("refuses with 403 app_not_attached an app the admin attaches to no client", async () => {
    gateway.stop();
    gateway = startGateway({ clientState: false });
    gateway.store.replaceCreditBalances({
      asOf: "2030-01-15T10:30:00.000Z",
      balances: [
        {
          app: "other-app",
          balanceHundredths: 100,
          lowBalanceThresholdHundredths: 0,
        },
      ],
    });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    await expectMeteredError(response, gateway.logs, 403, "app_not_attached");
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("puts the live balance in the headers of every relayed response, body unchanged", async () => {
    gateway.sendClientState({
      balanceHundredths: 10_000,
      blockingThresholdHundredths: -500,
    });
    const [held] = gateway.store.clientStates();
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const success = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(readBalanceHeaders(success.headers)).toEqual({
      balanceHundredths: 10_000,
      thresholdHundredths: -500,
      version: held?.version,
      asOf: expect.any(String),
    });
    expect(await bytesOf(success)).toEqual(fixture("openai-responses.json"));
    // The next response deducts the call that ended: 9 470 µ$ at 23
    // credits a dollar is 21.781 hundredths, rounded up.
    await recordsOnceWritten();
    gateway.provider.respond = () =>
      jsonResponse("openai-error-rate-limit.json", 429);
    const providerError = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(providerError.status).toBe(429);
    expectNoMeteredErrorHeaders(providerError);
    expect(readBalanceHeaders(providerError.headers)).toMatchObject({
      balanceHundredths: 10_000 - 22,
    });
    expect(await bytesOf(providerError)).toEqual(
      fixture("openai-error-rate-limit.json"),
    );
    gateway.provider.respond = () =>
      chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 64,
        headers: sse,
      });
    const streamed = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(readBalanceHeaders(streamed.headers)).not.toBeNull();
    expect(await bytesOf(streamed)).toEqual(
      fixture("openai-responses-stream.sse"),
    );
  });

  it("never relays a provider's own X-Metered headers", async () => {
    gateway.provider.respond = () =>
      new Response(fixture("openai-responses.json"), {
        headers: {
          "content-type": "application/json",
          "x-metered-balance": "999999999",
          "x-metered-error": "credits_exhausted",
        },
      });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.headers.get("x-metered-balance")).toBe(
      String(TEST_CLIENT_STATE.balanceHundredths),
    );
    expectNoMeteredErrorHeaders(response);
  });
});

describe("headers, by allow-list", () => {
  it("sends the provider only the content headers, its own beta header and the operator's key", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    await gateway.post("/openai/responses", {
      headers: {
        ...REFS,
        accept: "application/json",
        "openai-beta": "sample",
        "openai-organization": "org-other",
        "openai-project": "proj-other",
        "x-goog-user-project": "other-project",
        "x-http-method-override": "GET",
        "x-server-timeout": "1",
        "x-goog-request-params": "other",
        "user-agent": "sample-app/1.0 (internal-host)",
        "x-stainless-os": "Linux",
        connection: "x-hop-header",
        "x-hop-header": "value",
      },
    });
    const [received] = gateway.provider.received;
    const names = [...(received?.headers.keys() ?? [])];
    expect(names).toEqual(
      expect.arrayContaining([
        "accept",
        "authorization",
        "content-type",
        "openai-beta",
      ]),
    );
    for (const name of [
      "openai-organization",
      "openai-project",
      "x-goog-user-project",
      "x-http-method-override",
      "x-server-timeout",
      "x-goog-request-params",
      "x-stainless-os",
      "x-hop-header",
    ]) {
      expect(received?.headers.get(name)).toBeNull();
    }
    expect(received?.headers.get("user-agent")).not.toContain("sample-app");
  });

  it("sends a Gemini call without OpenAI's headers", async () => {
    gateway.provider.respond = () =>
      jsonResponse("gemini-generate-content.json");
    await gateway.post(
      "/genai/v1beta/models/example-gemini-vision-model:generateContent",
      { auth: "goog", headers: { ...REFS, "openai-beta": "sample" } },
    );
    const [received] = gateway.provider.received;
    expect(received?.headers.get("openai-beta")).toBeNull();
    expect(received?.headers.get("x-goog-api-key")).toBeNull();
  });

  it("returns the app only the content, retry and request id headers of the provider", async () => {
    gateway.provider.respond = () =>
      new Response(fixture("openai-error-rate-limit.json"), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "2",
          "x-request-id": "req_example",
          "openai-organization": "org-operator",
          "openai-project": "proj-operator",
          "x-ratelimit-limit-requests": "500",
          "alt-svc": 'h3=":443"',
          "x-goog-example": "value",
          "set-cookie": "session=provider",
          server: "provider-frontend",
        },
      });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("retry-after")).toBe("2");
    expect(response.headers.get("x-request-id")).toBe("req_example");
    for (const name of [
      "openai-organization",
      "openai-project",
      "x-ratelimit-limit-requests",
      "alt-svc",
      "x-goog-example",
      "set-cookie",
    ]) {
      expect(response.headers.get(name)).toBeNull();
    }
    expect(response.headers.get("server")).not.toBe("provider-frontend");
  });
});

describe("requests that would hide the usage or be billed apart", () => {
  const gemini =
    "/genai/v1beta/models/example-gemini-vision-model:generateContent";
  const geminiStream =
    "/genai/v1beta/models/example-gemini-vision-model:streamGenerateContent";

  async function expectRefused(response: Response, type: MeteredErrorType) {
    await expectMeteredError(response, gateway.logs, 400, type);
    expect(gateway.provider.received).toHaveLength(0);
    expect(gateway.store.usageRecords()).toHaveLength(0);
  }

  it.each([
    ["/openai/responses?fields=output"],
    ["/openai/embeddings?alt=proto"],
    ["/v1/ocr?prettyPrint=false"],
    [`${gemini}?$fields=candidates`],
    [`${gemini}?fields=candidates`],
    [`${gemini}?alt=proto`],
    [`${gemini}?alt=sse`],
    [`${geminiStream}?alt=json`],
    [`${geminiStream}?alt=sse&$alt=json`],
    [`${geminiStream}?alt=sse&alt=proto`],
    [`${geminiStream}?alt=sse&quotaUser=other`],
    [`${gemini}?key=mtr_${"k".repeat(43)}`],
  ])("refuses the query of %s with 400, forwarding nothing", async (path) => {
    await expectRefused(
      await gateway.post(path, { headers: REFS }),
      "unsupported_query",
    );
  });

  it("refuses a body that is not a JSON object", async () => {
    await expectRefused(
      await gateway.post("/openai/responses", {
        headers: REFS,
        body: "[]",
      }),
      "unsupported_body",
    );
  });

  it("refuses a field mask header, which strips the usage from the response", async () => {
    await expectRefused(
      await gateway.post(gemini, {
        auth: "goog",
        headers: { ...REFS, "X-Goog-FieldMask": "candidates" },
      }),
      "unsupported_header",
    );
  });

  it("refuses an OpenAI call run in the background, metered nowhere", async () => {
    await expectRefused(
      await gateway.post("/openai/responses", {
        headers: REFS,
        body: JSON.stringify({
          model: "example-openai-text-model",
          background: true,
          store: true,
          input: "synthetic",
        }),
      }),
      "unsupported_option",
    );
  });

  it.each([
    [{ type: "web_search" }],
    [{ type: "web_search_preview" }],
    [{ type: "file_search", vector_store_ids: ["vs_example"] }],
    [{ type: "code_interpreter", container: { type: "auto" } }],
    [{ type: "image_generation" }],
    [{ type: "mcp", server_label: "example" }],
  ])(
    "refuses the OpenAI hosted tool %j, billed apart and not priced",
    async (tool) => {
      await expectRefused(
        await gateway.post("/openai/responses", {
          headers: REFS,
          body: JSON.stringify({
            model: "example-openai-text-model",
            tools: [{ type: "function", name: "lookup", parameters: {} }, tool],
            input: "synthetic",
          }),
        }),
        "unsupported_tool",
      );
    },
  );

  it.each([
    [{ background: "yes" }],
    [{ service_tier: "priority" }],
    [{ service_tier: "flex" }],
    [{ prompt: { id: "pmpt_example" } }],
  ])("refuses the OpenAI option %j, run or priced apart", async (option) => {
    await expectRefused(
      await gateway.post("/openai/responses", {
        headers: REFS,
        body: JSON.stringify({
          model: "example-openai-text-model",
          input: "synthetic",
          ...option,
        }),
      }),
      "unsupported_option",
    );
  });

  it.each<[string, { body: string; headers?: Record<string, string> }]>([
    ["not JSON", { body: "model=example" }],
    ["a JSON array", { body: "[]" }],
    [
      "sent as another type",
      { body: "{}", headers: { "content-type": "application/x-protobuf" } },
    ],
  ])("refuses a body %s", async (_case, init) => {
    const response = await gateway.post("/openai/embeddings", {
      ...init,
      headers: { ...REFS, ...init.headers },
    });
    expect(response.status).toBe(400);
    expect(gateway.provider.received).toHaveLength(0);
  });

  it.each([
    [{ googleSearch: {} }],
    [{ googleSearchRetrieval: {} }],
    [{ enterpriseWebSearch: {} }],
    [{ googleMaps: {} }],
    [{ retrieval: { vertexAiSearch: { datastore: "example" } } }],
  ])(
    "refuses the Gemini tool %j, billed apart and not priced",
    async (tool) => {
      await expectRefused(
        await gateway.post(gemini, {
          auth: "goog",
          headers: REFS,
          body: JSON.stringify({ contents: [], tools: [tool] }),
        }),
        "unsupported_tool",
      );
    },
  );

  it.each([["document_annotation_format"], ["bbox_annotation_format"]])(
    "refuses a Mistral OCR call with %s, priced apart",
    async (field) => {
      await expectRefused(
        await gateway.post("/v1/ocr", {
          headers: REFS,
          body: JSON.stringify({
            model: "example-mistral-ocr-model",
            document: {
              type: "image_url",
              image_url: "data:image/png;base64,",
            },
            [field]: { type: "json_schema" },
          }),
        }),
        "unsupported_option",
      );
    },
  );

  it("relays what the client library sends: function tools, store false, reasoning, JSON schema", async () => {
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: JSON.stringify({
        model: "example-openai-text-model",
        store: false,
        include: ["reasoning.encrypted_content"],
        reasoning: { effort: "high", summary: "detailed" },
        text: { format: { type: "json_schema", strict: true, name: "r" } },
        tools: [{ type: "function", name: "lookup", parameters: {} }],
        service_tier: "auto",
        background: false,
        input: "synthetic",
      }),
    });
    expect(response.status).toBe(200);
  });

  it("relays a Gemini stream asked as server-sent events, and Gemini function tools", async () => {
    gateway.provider.respond = () =>
      chunkedResponse(fixture("gemini-stream.sse"), {
        size: 500,
        headers: { "content-type": "text/event-stream" },
      });
    const response = await gateway.post(`${geminiStream}?alt=sse`, {
      auth: "goog",
      headers: REFS,
      body: JSON.stringify({
        contents: [],
        tools: [{ functionDeclarations: [{ name: "lookup" }] }],
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
  });
});

describe("unknown usage", () => {
  const sse = { "content-type": "text/event-stream" };

  it("records a success without readable usage at an unknown cost, never 0, and says so", async () => {
    gateway.provider.respond = () =>
      new Response(JSON.stringify({ model: "example-openai-text-model" }), {
        headers: { "content-type": "application/json" },
      });
    await (await gateway.post("/openai/responses", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      status: 200,
      outcome: "completed",
      usageUnknown: true,
      costMicroUsd: null,
    });
    expect(gateway.logs).toContainEqual({
      level: "warn",
      msg: "usage unknown",
      provider: "openai",
      operation: "responses",
      model: "example-openai-text-model",
      status: 200,
      outcome: "completed",
    });
    expect(gateway.alerts.read().counts).toEqual([
      {
        kind: "usage_unknown",
        provider: "openai",
        operation: "responses",
        model: "example-openai-text-model",
        outcome: "completed",
        count: 1,
      },
    ]);
  });

  it("records a stream the app cut before its usage at an unknown cost", async () => {
    const stream = fixture("openai-responses-stream.sse");
    gateway.provider.respond = () =>
      chunkedResponse(stream, { size: 40, delayMs: 50, headers: sse });
    const app = new AbortController();
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      signal: app.signal,
    });
    await response.body?.getReader().read();
    app.abort();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      outcome: "aborted",
      usageUnknown: true,
      costMicroUsd: null,
    });
  });

  it("records a Gemini stream cut after a partial usage at an unknown cost", async () => {
    const stream = fixture("gemini-stream.sse");
    gateway.stop();
    gateway = startGateway({ env: { UPSTREAM_TIMEOUT_MS: "300" } });
    gateway.provider.respond = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            controller.enqueue(stream.subarray(0, stream.byteLength - 20));
            // Never ends: the gateway's timeout cuts it.
            await new Promise(() => {});
          },
        }),
        { headers: sse },
      );
    const response = await gateway.post(
      "/genai/v1beta/models/example-gemini-vision-model:streamGenerateContent?alt=sse",
      { auth: "goog", headers: REFS },
    );
    await expect(response.text()).rejects.toThrow();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      outcome: "timeout",
      usageUnknown: true,
      costMicroUsd: null,
    });
  });

  it("keeps an error response without usage at no cost", async () => {
    gateway.provider.respond = () =>
      jsonResponse("openai-error-rate-limit.json", 429);
    await (await gateway.post("/openai/responses", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({ usageUnknown: false, costMicroUsd: 0 });
  });
});

describe("resources", () => {
  /** A call whose body arrives as `body` streams it, never ending if told so. */
  function postStreamed(body: ReadableStream<Uint8Array>) {
    return fetch(`${gateway.url}/openai/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.key}`,
        "content-type": "application/json",
        ...REFS,
      },
      body,
      duplex: "half",
    } as RequestInit);
  }
  const never = () =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"input":'));
        await new Promise(() => {});
      },
    });

  it("counts a call against its key's limit before reading its body, and frees it when the body does not come in time", async () => {
    gateway.stop();
    gateway = startGateway({
      env: { MAX_CONCURRENT_CALLS_PER_KEY: "1", UPSTREAM_TIMEOUT_MS: "400" },
    });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const first = postStreamed(never());
    await Bun.sleep(100);
    const second = await gateway.post("/openai/responses", { headers: REFS });
    await expectMeteredError(
      second,
      gateway.logs,
      429,
      "too_many_concurrent_calls",
    );
    await expectMeteredError(await first, gateway.logs, 408, "request_timeout");
    const third = await gateway.post("/openai/responses", { headers: REFS });
    expect(third.status).toBe(200);
    expect(gateway.provider.received).toHaveLength(1);
  });

  it("refuses a streamed body over the cap as it comes, without a length", async () => {
    gateway.stop();
    gateway = startGateway({ env: { MAX_BODY_BYTES: "1024" } });
    let sent = 0;
    const response = await postStreamed(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 512;
          controller.enqueue(new Uint8Array(512).fill(32));
          if (sent >= 64 * 1024) controller.close();
        },
      }),
    );
    expect(response.status).toBe(413);
    expect(gateway.provider.received).toHaveLength(0);
  });

  it("keeps a relayed call open through a silence longer than the server's idle timeout", async () => {
    gateway.stop();
    gateway = startGateway({ idleTimeoutSeconds: 1 });
    const stream = fixture("openai-responses-stream.sse");
    gateway.provider.respond = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(stream.subarray(0, 100));
            await Bun.sleep(5000);
            controller.enqueue(stream.subarray(100));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(await bytesOf(response)).toEqual(stream);
  }, 15_000);

  it("answers an unexpected error with a 500 that logs its kind only", async () => {
    gateway.stop();
    gateway = startGateway({
      store: (store) => ({
        ...store,
        appOfKey: () => {
          throw new TypeError(`${REQUEST_MARKER} in an error message`);
        },
      }),
    });
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(
      JSON.stringify(
        await expectMeteredError(response, gateway.logs, 500, "gateway_error"),
      ),
    ).not.toContain(REQUEST_MARKER);
    expect(gateway.logs).toContainEqual({
      level: "error",
      msg: "request failed",
      error: "TypeError",
      requestId: response.headers.get("X-Metered-Request-Id"),
    });
    expect(JSON.stringify(gateway.logs)).not.toContain(REQUEST_MARKER);
  });
});

describe("calls in flight on record", () => {
  it("writes a started record before sending a call, at an unknown cost, and replaces it when the call ends", async () => {
    let release = () => {};
    gateway.provider.respond = () =>
      new Promise((resolve) => {
        release = () => resolve(jsonResponse("openai-responses.json"));
      });
    const response = gateway.post("/openai/responses", { headers: REFS });
    await eventually(() => gateway.provider.received.length === 1);
    expect(gateway.store.usageRecords()).toEqual([
      expect.objectContaining({
        app: "sample-app",
        copyRef: REFS["X-Copy-Ref"],
        attemptRef: REFS["X-Attempt-Ref"],
        provider: "openai",
        operation: "responses",
        model: "example-openai-text-model",
        status: 0,
        outcome: "started",
        usageUnknown: true,
        costMicroUsd: null,
      }),
    ]);
    release();
    await (await response).text();
    const records = await recordsOnceWritten();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: "completed",
      usageUnknown: false,
      costMicroUsd: 9470,
    });
  });

  it("writes no record of a call refused before it is sent", async () => {
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
      body: '{"model":"example-openai-text-model","background":true}',
    });
    expect(response.status).toBe(400);
    expect(gateway.store.usageRecords()).toEqual([]);
  });

  it("ends, as it starts, the calls a stopped gateway left in flight: interrupted, dated now, at an unknown cost, and logged with the oldest start", () => {
    const startedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    gateway.stop();
    const before = Date.now();
    gateway = startGateway({
      store: (store) => {
        store.recordCallStart({
          at: startedAt.toISOString(),
          app: "sample-app",
          keyId: store.listAppKeys()[0]?.id ?? 0,
          copyRef: REFS["X-Copy-Ref"],
          attemptRef: REFS["X-Attempt-Ref"],
          provider: "openai",
          operation: "responses",
          model: "example-openai-text-model",
          priceListVersion: "test-2030-01-01",
        });
        return store;
      },
    });
    const [record] = gateway.store.usageRecords();
    expect(record).toMatchObject({
      outcome: "interrupted",
      usageUnknown: true,
      costMicroUsd: null,
    });
    expect(Date.parse(record?.at ?? "")).toBeGreaterThanOrEqual(before);
    expect(gateway.logs).toContainEqual({
      level: "warn",
      msg: "calls interrupted",
      calls: 1,
      oldestStartedAt: startedAt.toISOString(),
    });
    expect(gateway.alerts.read().counts).toEqual([
      {
        kind: "calls_interrupted",
        oldestStartedAt: startedAt.toISOString(),
        count: 1,
      },
    ]);
  });
});

describe("usage records and logs", () => {
  it("records a model missing from the price list without a cost, and says so", async () => {
    gateway.provider.respond = () =>
      new Response(
        JSON.stringify({
          model: "unpriced-model",
          usage: { prompt_tokens: 5, total_tokens: 5 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    await (await gateway.post("/v1/embeddings", { headers: REFS })).text();
    const [record] = await recordsOnceWritten();
    expect(record).toMatchObject({
      model: "unpriced-model",
      usage: { inputTokens: 5 },
      costMicroUsd: null,
    });
    await eventually(() =>
      gateway.logs.some((line) => line.msg === "price missing"),
    );
    expect(gateway.alerts.read().counts).toEqual([
      {
        kind: "price_missing",
        provider: "mistral",
        model: "unpriced-model",
        count: 1,
      },
    ]);
  });

  it("counts a model whose name is not a model id under no model, for the admin's alerts", async () => {
    gateway.provider.respond = () =>
      new Response(
        JSON.stringify({
          model: `${REQUEST_MARKER} not a model id`,
          usage: { prompt_tokens: 5, total_tokens: 5 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    await (await gateway.post("/v1/embeddings", { headers: REFS })).text();
    await eventually(() =>
      gateway.logs.some((line) => line.msg === "price missing"),
    );
    expect(gateway.alerts.read().counts).toEqual([
      { kind: "price_missing", provider: "mistral", model: null, count: 1 },
    ]);
  });

  it("counts the calls refused under their metered error type, for the admin's alerts", async () => {
    await gateway.post("/openai/responses", { headers: REFS, auth: null });
    await gateway.post("/openai/responses", { headers: REFS, auth: null });
    await gateway.post("/openai/responses", {
      headers: { "X-Copy-Ref": "not a ref" },
    });
    expect(gateway.alerts.read().counts).toEqual([
      { kind: "call_refused", reason: "invalid_app_key", count: 2 },
      { kind: "call_refused", reason: "invalid_usage_ref", count: 1 },
    ]);
  });

  it("still relays the call when the usage record cannot be written", async () => {
    gateway.stop();
    gateway = startGateway({
      store: (store) => ({
        ...store,
        recordUsage: () => {
          throw new Error("disk full");
        },
      }),
    });
    gateway.provider.respond = () => jsonResponse("openai-responses.json");
    const response = await gateway.post("/openai/responses", {
      headers: REFS,
    });
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(fixture("openai-responses.json"));
    await eventually(() =>
      gateway.logs.some((line) => line.msg === "usage record not written"),
    );
    const line = gateway.logs.find(
      (entry) => entry.msg === "usage record not written",
    );
    expect(line).toMatchObject({
      copyRef: REFS["X-Copy-Ref"],
      costMicroUsd: 9470,
      error: "Error",
    });
  });

  it("keeps no content and no key in the logs or the usage store", async () => {
    gateway.provider.respond = () =>
      chunkedResponse(fixture("openai-responses-stream.sse"), {
        size: 64,
        headers: { "content-type": "text/event-stream" },
      });
    await (
      await gateway.post("/openai/responses", {
        headers: REFS,
        body: responsesRequest,
      })
    ).text();
    gateway.provider.respond = () => jsonResponse("mistral-ocr.json");
    await (await gateway.post("/v1/ocr", { headers: REFS })).text();
    await recordsOnceWritten(2);

    const logs = JSON.stringify(gateway.logs);
    const stored = ["gateway.sqlite", "gateway.sqlite-wal"]
      .map((name) => {
        try {
          return readFileSync(join(gateway.dataDir, name)).toString("latin1");
        } catch {
          return "";
        }
      })
      .join("");
    for (const secret of [
      REQUEST_MARKER,
      OUTPUT_MARKER,
      gateway.key,
      PROVIDER_KEYS.openai,
      PROVIDER_KEYS.mistral,
    ]) {
      expect(logs).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    expect(gateway.logs.filter((line) => line.msg === "call")).toHaveLength(2);
  });
});

describe("other routes", () => {
  it("answers 404 on a path no method serves, with its request id in the logs", async () => {
    const response = await fetch(`${gateway.url}/openai/responses`);
    await expectMeteredError(response, gateway.logs, 404, "unknown_route");
    expect(gateway.logs).toEqual([
      {
        level: "warn",
        msg: "request refused",
        status: 404,
        reason: "unknown_route",
        requestId: response.headers.get("X-Metered-Request-Id"),
      },
    ]);
  });

  it("answers the health check without a key, revealing nothing", async () => {
    const response = await fetch(`${gateway.url}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("answers 404 on a path that is not a route, forwarding nothing", async () => {
    const response = await gateway.post("/openai/files", { headers: REFS });
    await expectMeteredError(response, gateway.logs, 404, "unknown_route");
    expect(gateway.provider.received).toHaveLength(0);
  });
});

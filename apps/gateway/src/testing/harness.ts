import {
  createPublicKey,
  createVerify,
  generateKeyPairSync,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientState, priceListSchema } from "@iamlucasb/metered-protocol";
import { loadConfig } from "../config";
import { createGateway, gatewayServerOptions, type LogLine } from "../gateway";
import {
  createGatewayAlertCounter,
  type GatewayAlertCounter,
} from "../gateway-alerts";
import { createPricer } from "../pricing";
import { openStore, type Store } from "../store";

// Test support: a fake provider server standing for OpenAI, Vertex AI (and
// Google's token endpoint) and Mistral, and a gateway served in front of it.
// Everything runs on 127.0.0.1; no test reaches a real provider.

const FIXTURES = new URL("../../test/fixtures/", import.meta.url);

/** A recorded fixture, as bytes. */
export function fixture(name: string): Buffer {
  return readFileSync(new URL(name, FIXTURES));
}

export const PROVIDER_KEYS = {
  openai: "sk-test-openai-0000",
  mistral: "test-mistral-0000",
} as const;

export const VERTEX_ACCESS_TOKEN = "test-vertex-access-token-0000";

/** A request the fake provider received. */
export type ReceivedRequest = {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
  /** Resolves when the gateway cancels the request (client gone, timeout). */
  readonly aborted: Promise<void>;
};

export type FakeProvider = {
  readonly url: string;
  readonly received: ReceivedRequest[];
  /** Requests to Google's token endpoint, with valid signatures. */
  tokenRequests: number;
  /** The service account the gateway uses, its token URI on this server. */
  readonly serviceAccount: object;
  respond: (request: ReceivedRequest) => Response | Promise<Response>;
  stop(): void;
};

/** A service account with a throwaway key pair made for the test run. */
function testServiceAccount(tokenUri: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    account: {
      type: "service_account",
      project_id: "sample-project",
      private_key_id: "test",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      client_email: "gateway@sample-project.iam.gserviceaccount.com",
      token_uri: tokenUri,
    },
    publicKey: publicKey.export({ type: "spki", format: "pem" }),
  };
}

function startFakeProvider(): FakeProvider {
  let publicKey = "";
  const fake: FakeProvider = {
    url: "",
    received: [],
    tokenRequests: 0,
    serviceAccount: {},
    respond: () => new Response("no response set", { status: 500 }),
    stop: () => {},
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        const [header, claims, signature] = (form.get("assertion") ?? "").split(
          ".",
        );
        const valid = createVerify("RSA-SHA256")
          .update(`${header}.${claims}`)
          .verify(createPublicKey(publicKey), signature ?? "", "base64url");
        if (!valid) return new Response("bad assertion", { status: 400 });
        fake.tokenRequests += 1;
        return Response.json({
          access_token: VERTEX_ACCESS_TOKEN,
          expires_in: 3599,
          token_type: "Bearer",
        });
      }
      const received: ReceivedRequest = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
        body: new Uint8Array(await request.arrayBuffer()),
        aborted: new Promise((resolve) =>
          request.signal.addEventListener("abort", () => resolve()),
        ),
      };
      fake.received.push(received);
      return fake.respond(received);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const { account, publicKey: key } = testServiceAccount(`${url}/token`);
  publicKey = key;
  return Object.assign(fake, {
    url,
    serviceAccount: account,
    stop: () => server.stop(true),
  });
}

/** Fictitious prices, priced on the example model ids of the fixtures. */
export const TEST_PRICE_LIST = priceListSchema.parse({
  version: "test-2030-01-01",
  currency: "USD",
  models: [
    {
      provider: "openai",
      model: "example-openai-text-model",
      aliases: ["example-openai-text-model-2030-01-01"],
      toConfirm: true,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perMillionTokens: {
        input: 1,
        cachedInput: 0.1,
        cacheWrite: 1.25,
        output: 8,
      },
    },
    {
      provider: "openai",
      model: "example-openai-embedding-model",
      toConfirm: true,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perMillionTokens: { input: 0.01, output: 0 },
    },
    {
      provider: "gemini",
      model: "example-gemini-vision-model",
      toConfirm: true,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perMillionTokens: { input: 0.5, output: 3 },
    },
    {
      provider: "mistral",
      model: "example-mistral-ocr-model",
      toConfirm: true,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perUnit: { unit: "page", price: 0.001 },
    },
    {
      provider: "mistral",
      model: "example-mistral-embedding-model",
      toConfirm: true,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-01",
      perMillionTokens: { input: 0.1, output: 0 },
    },
  ],
});

export type TestGateway = {
  readonly url: string;
  /** A valid app key of `sample-app`. */
  readonly key: string;
  readonly store: Store;
  readonly dataDir: string;
  readonly logs: LogLine[];
  /** The alerts the gateway counted for the admin (ADR 0040). */
  readonly alerts: GatewayAlertCounter;
  readonly provider: FakeProvider;
  /** POST to the gateway with the app key and a JSON body. */
  post(path: string, init?: PostInit): Promise<Response>;
  /**
   * Has the gateway accept a new state of the test client, as the admin
   * would send it: {@link TEST_CLIENT_STATE} with `fields`, under the next
   * version.
   */
  sendClientState(fields?: Partial<Omit<ClientState, "version">>): void;
  stop(): void;
};

/**
 * The state of the test client the gateway holds by default: `sample-app`
 * with ample, fictitious credits, at a fictitious rate of 23 credits a
 * dollar.
 */
export const TEST_CLIENT_STATE: ClientState = {
  clientId: 1,
  version: 1,
  balanceHundredths: 1_000_000,
  blockingThresholdHundredths: 0,
  rateHundredthsPerMillionUsd: 2_300_000_000,
  apps: ["sample-app"],
};

/**
 * The body a test call sends when it sets none: an object naming a priced
 * model, as the gateway checks it; a Gemini path names its model itself.
 */
const DEFAULT_BODIES: Readonly<Record<string, string>> = {
  "/openai/responses": '{"model":"example-openai-text-model"}',
  "/openai/embeddings": '{"model":"example-openai-embedding-model"}',
  "/v1/ocr": '{"model":"example-mistral-ocr-model"}',
  "/v1/embeddings": '{"model":"example-mistral-embedding-model"}',
};

export type PostInit = {
  /** Default: a JSON object naming a priced model for the path. */
  readonly body?: string | Uint8Array;
  readonly headers?: Record<string, string>;
  /** Default: `Authorization: Bearer <key>`; null: no key. */
  readonly auth?: "bearer" | "goog" | null;
  readonly signal?: AbortSignal;
};

export function startGateway(
  options: {
    readonly env?: Record<string, string>;
    readonly store?: (store: Store) => Store;
    /** The server's idle timeout, in seconds; default: the gateway's. */
    readonly idleTimeoutSeconds?: number;
    /** False: the gateway holds no client state; default: the test client's. */
    readonly clientState?: boolean;
  } = {},
): TestGateway {
  const provider = startFakeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), "metered-gateway-"));
  const store = openStore(join(dataDir, "gateway.sqlite"));
  const { key } = store.addAppKey("sample-app");
  const config = loadConfig({
    DATA_DIR: dataDir,
    PRICE_LIST_PATH: "unused-in-tests.json",
    OPENAI_API_KEY: PROVIDER_KEYS.openai,
    OPENAI_BASE_URL: `${provider.url}/openai-upstream/v1`,
    MISTRAL_API_KEY: PROVIDER_KEYS.mistral,
    MISTRAL_BASE_URL: `${provider.url}/mistral-upstream`,
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(provider.serviceAccount),
    VERTEX_BASE_URL: `${provider.url}/vertex-upstream`,
    ...options.env,
  });
  const logs: LogLine[] = [];
  const alerts = createGatewayAlertCounter();
  const app = createGateway({
    config,
    store: options.store?.(store) ?? store,
    pricer: createPricer(TEST_PRICE_LIST),
    log: (line) => logs.push(line),
    alerts,
  });
  const server = Bun.serve({
    ...gatewayServerOptions(config),
    ...(options.idleTimeoutSeconds !== undefined && {
      idleTimeout: options.idleTimeoutSeconds,
    }),
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
  });
  const url = `http://127.0.0.1:${server.port}`;
  const versions = new Map<number, number>();
  const sendClientState = (fields: Partial<ClientState> = {}) => {
    const clientId = fields.clientId ?? TEST_CLIENT_STATE.clientId;
    const version = (versions.get(clientId) ?? 0) + 1;
    versions.set(clientId, version);
    const accepted = store.acceptClientState(
      { ...TEST_CLIENT_STATE, ...fields, version },
      config.clientStateRules,
      new Date().toISOString(),
    );
    if (accepted.kind !== "accepted") throw new Error(accepted.kind);
  };
  if (options.clientState !== false) sendClientState();
  return {
    url,
    sendClientState,
    key,
    store,
    dataDir,
    logs,
    alerts,
    provider,
    post(path, init = {}) {
      const auth = init.auth === undefined ? "bearer" : init.auth;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(auth === "bearer" && { authorization: `Bearer ${key}` }),
        ...(auth === "goog" && { "x-goog-api-key": key }),
        ...init.headers,
      };
      return fetch(`${url}${path}`, {
        method: "POST",
        headers,
        body: init.body ?? DEFAULT_BODIES[path.split("?")[0] ?? ""] ?? "{}",
        ...(init.signal && { signal: init.signal }),
      });
    },
    stop() {
      server.stop(true);
      provider.stop();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A response that streams `bytes` in chunks of `size`, `delayMs` apart. */
export function chunkedResponse(
  bytes: Uint8Array,
  init: { size: number; delayMs?: number; headers: Record<string, string> },
): Response {
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        if (init.delayMs) await Bun.sleep(init.delayMs);
        controller.enqueue(bytes.slice(offset, offset + init.size));
        offset += init.size;
      },
    }),
    { headers: init.headers },
  );
}

/** Waits until `check` holds, or fails after `timeoutMs`. */
export async function eventually(
  check: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

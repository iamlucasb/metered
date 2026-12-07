import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_CATALOG_COMMIT } from "../../apps/admin/src/testing/dev-catalog";
import {
  CONSUMPTION_API_PATHS,
  generateRequestSigningKeys,
  INTERNAL_API_PATHS,
  type PriceList,
  priceListSchema,
  type RequestSigner,
  readRequestSigner,
} from "../../packages/protocol/src/index";
import { type Browser, findChrome, launchBrowser } from "./browser";
import { FAKE_USAGE, OUTPUT_MARKER } from "./fake-usage";

// `bun run test:stack`: the whole platform as it is deployed, on this
// machine, with no paid call. It builds the gateway's and the admin's images
// from this checkout, starts deploy/compose.yaml with
// deploy/test/compose.stack-test.yaml (fake providers, models.dev and SMTP
// server, a consuming app), walks the operator's and the consuming app's
// journey end to end (secrets from files, setup with a passkey in headless
// Chrome, app keys and limits, metered calls, reports and debits, refunds,
// invoices and reminders, safety caps, a price list from models.dev,
// signature replays, the audit log), then the operations (health, hardening,
// restarts, backup and restore into fresh volumes), and removes everything
// it made: containers, networks, volumes, images, files. Throwaway keys and
// fictitious data only.
//
// Needs Docker with Compose, and Chrome or Chromium (CHROME_PATH).
// STACK_TEST_KEEP=1 leaves the stack running for a look (then
// `bun deploy/test/stack-test.ts --down`).

const root = join(import.meta.dir, "../..");
const PROJECT = "metered-stacktest";
const APP_NETWORK = `${PROJECT}-app`;
const RESTORED_VOLUMES = {
  gateway: `${PROJECT}-restored-gateway-data`,
  admin: `${PROJECT}-restored-admin-data`,
};
const IMAGES = {
  gateway: "metered-gateway:stack-test",
  admin: "metered-admin:stack-test",
  tools: "metered-stacktest-tools:stack-test",
};
const CONTAINERS = {
  gateway: `${PROJECT}-gateway-1`,
  admin: `${PROJECT}-admin-1`,
  adminFakes: `${PROJECT}-admin-fakes-1`,
  providers: `${PROJECT}-fake-providers-1`,
  client: `${PROJECT}-app-client-1`,
};
const GATEWAY = "http://metered-gateway:8080";
const INTERNAL = "http://metered-gateway-internal:8081";
/** The consuming app of the journey, and a second one for its safety cap. */
const APP = "stack-app";
const CAPPED_APP = "stack-capped-app";
const UI_APP = "stack-ui-app";
const VERTEX_PROJECT = "stack-test-project";
const PROMPT_MARKER = `STACK-PROMPT-MARKER-${randomBytes(6).toString("hex")}`;

// ---------------------------------------------------------------------------
// Results

type Result = { readonly name: string; readonly ok: boolean };
const results: Result[] = [];

function check(name: string, ok: boolean, detail?: unknown): boolean {
  results.push({ name, ok });
  const suffix =
    ok || detail === undefined
      ? ""
      : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${suffix}`);
  return ok;
}

function step(title: string) {
  console.log(`\n== ${title}`);
}

/** A failure the rest of the journey cannot go on without. */
function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined || value === false) {
    throw new Error(`stack test stopped: ${what}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Processes

type Run = { code: number; stdout: string; stderr: string };

function sh(
  args: string[],
  options: {
    stdin?: string;
    env?: Record<string, string>;
    allowFailure?: boolean;
    show?: boolean;
  } = {},
): Run {
  const result = Bun.spawnSync(args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    stdout: options.show ? "inherit" : "pipe",
    stderr: options.show ? "inherit" : "pipe",
  });
  const run = {
    code: result.exitCode ?? 1,
    stdout: result.stdout?.toString() ?? "",
    stderr: result.stderr?.toString() ?? "",
  };
  if (run.code !== 0 && !options.allowFailure) {
    // The command line is shown, never its output: it may hold a key.
    throw new Error(
      `${args.slice(0, 4).join(" ")}… failed (${run.code}): ${run.stderr.slice(-1500)}`,
    );
  }
  return run;
}

/** Enough for `down`; the real settings come with the stack's files. */
const PLACEHOLDER_ENV: Record<string, string> = {
  METERED_GATEWAY_IMAGE: IMAGES.gateway,
  METERED_ADMIN_IMAGE: IMAGES.admin,
  STACK_TEST_TOOLS_IMAGE: IMAGES.tools,
  GATEWAY_ENV_FILE: "/dev/null",
  GATEWAY_SECRETS_DIR: "/dev/null",
  ADMIN_ENV_FILE: "/dev/null",
  ADMIN_SECRETS_DIR: "/dev/null",
  PRICE_LIST_FILE: "/dev/null",
  APP_NETWORK,
  FAKE_OPENAI_KEY: "-",
  FAKE_MISTRAL_KEY: "-",
  FAKE_VERTEX_PUBLIC_KEY: "-",
  FAKE_VERTEX_CLIENT_EMAIL: "-",
};
let composeEnv = PLACEHOLDER_ENV;
const composeFiles = [
  "deploy/compose.yaml",
  "deploy/test/compose.stack-test.yaml",
];

function compose(args: string[], allowFailure = false): Run {
  return sh(
    [
      "docker",
      "compose",
      "-p",
      PROJECT,
      ...composeFiles.flatMap((file) => ["-f", file]),
      ...args,
    ],
    { env: composeEnv, allowFailure },
  );
}

function logsOf(container: string): string {
  const run = sh(["docker", "logs", container], { allowFailure: true });
  return run.stdout + run.stderr;
}

function inspect<T>(container: string, format: string): T {
  return JSON.parse(
    sh(["docker", "inspect", container, "--format", `{{json ${format}}}`])
      .stdout,
  ) as T;
}

async function waitHealthy(container: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = sh(
      ["docker", "inspect", container, "--format", "{{.State.Health.Status}}"],
      { allowFailure: true },
    ).stdout.trim();
    if (status === "healthy") return true;
    if (Date.now() > deadline) return false;
    await Bun.sleep(1_000);
  }
}

// ---------------------------------------------------------------------------
// Requests from inside the stack

type ProbeRequest = {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly abortAfterFirstByte?: boolean;
};
type ProbeAnswer = {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly bodySha256: string;
  readonly requestSha256: string;
  readonly firstByteMs: number | null;
  readonly totalMs: number;
  readonly error: string | null;
};

function probe(container: string, requests: ProbeRequest[]): ProbeAnswer[] {
  return JSON.parse(
    sh(["docker", "exec", "-i", container, "bun", "deploy/test/probe.ts"], {
      stdin: JSON.stringify(requests),
    }).stdout,
  ) as ProbeAnswer[];
}

/** The same, without waiting: for a call in flight while something else happens. */
async function probeLater(
  container: string,
  requests: ProbeRequest[],
): Promise<ProbeAnswer[]> {
  const child = Bun.spawn(
    ["docker", "exec", "-i", container, "bun", "deploy/test/probe.ts"],
    {
      cwd: root,
      stdin: Buffer.from(JSON.stringify(requests)),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const out = await new Response(child.stdout).text();
  await child.exited;
  return JSON.parse(out) as ProbeAnswer[];
}

function probeOne(container: string, request: ProbeRequest): ProbeAnswer {
  return must(probe(container, [request])[0], "a probe answer");
}

const jsonOf = <T>(answer: ProbeAnswer): T => {
  try {
    return JSON.parse(answer.body) as T;
  } catch {
    return {} as T;
  }
};

const newRef = (prefix: string) =>
  `${prefix}_${randomBytes(12).toString("hex")}`;

type Refs = { copyRef?: string; attemptRef?: string };

/**
 * An AI call of the consuming app, with the headers an SDK adds; the app key
 * as a bearer token, or as Gemini's SDK sends it.
 */
function aiCall(
  path: string,
  body: unknown,
  key: string,
  refs: Refs = {},
  keyHeader: "bearer" | "x-goog-api-key" = "bearer",
): ProbeRequest {
  return {
    url: `${GATEWAY}${path}`,
    method: "POST",
    headers: {
      ...(keyHeader === "bearer"
        ? { authorization: `Bearer ${key}` }
        : { "x-goog-api-key": key }),
      "content-type": "application/json",
      "user-agent": "sample-app/1.0",
      "openai-organization": "org-app-smuggled",
      "openai-project": "proj_app_smuggled",
      "x-stainless-lang": "js",
      "x-goog-user-project": "another-project",
      ...(refs.copyRef !== undefined && { "x-copy-ref": refs.copyRef }),
      ...(refs.attemptRef !== undefined && {
        "x-attempt-ref": refs.attemptRef,
      }),
    },
    body: JSON.stringify(body),
  };
}

const MODELS = {
  text: "example-openai-text-model",
  openaiEmbedding: "example-openai-embedding-model",
  gemini: "example-gemini-vision-model",
  ocr: "example-mistral-ocr-model",
  mistralEmbedding: "example-mistral-embedding-model",
};

const PATHS = {
  responses: "/openai/responses",
  openaiEmbeddings: "/openai/embeddings",
  gemini: `/genai/v1beta/models/${MODELS.gemini}:generateContent`,
  geminiStream: `/genai/v1beta/models/${MODELS.gemini}:streamGenerateContent?alt=sse`,
  geminiStreamJson: `/genai/v1beta/models/${MODELS.gemini}:streamGenerateContent`,
  ocr: "/v1/ocr",
  mistralEmbeddings: "/v1/embeddings",
};

const scenario = (name: string) =>
  `${PROMPT_MARKER} synthetic copy. stack-scenario:${name}`;

const responsesBody = (name = "ok", extra: Record<string, unknown> = {}) => ({
  model: MODELS.text,
  input: scenario(name),
  store: false,
  reasoning: { effort: "low" },
  text: {
    format: {
      type: "json_schema",
      name: "note",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["note"],
        properties: { note: { type: "integer" } },
      },
    },
  },
  ...extra,
});

const geminiBody = (name = "ok") => ({
  contents: [
    {
      role: "user",
      parts: [
        { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
        { text: scenario(name) },
      ],
    },
  ],
  generationConfig: {
    temperature: 0,
    mediaResolution: "MEDIA_RESOLUTION_HIGH",
    thinkingConfig: { thinkingLevel: "LOW" },
  },
});

const ocrBody = (name = "ok") => ({
  model: MODELS.ocr,
  document: {
    type: "document_url",
    document_url: `https://documents.example/${PROMPT_MARKER}.pdf?${name === "ok" ? "" : `stack-scenario:${name}`}`,
  },
  include_image_base64: false,
});

/** The costs of the fake usage at the example price list (`example-0`), by hand. */
const EXAMPLE_COSTS = {
  // 100 000 uncached × 1 + 20 000 cached × 0.1 + 30 000 output × 8, per million.
  responses: 342_000,
  // 15 000 × 0.5 + (2 000 + 1 000) × 3, per million.
  gemini: 16_500,
  // 3 pages × 0.001.
  ocr: 3_000,
  // 500 × 0.01, per million.
  openaiEmbeddings: 5,
  // 1 000 × 0.1, per million.
  mistralEmbeddings: 100,
};

// ---------------------------------------------------------------------------
// The stack's files: settings, secrets, keys (throwaway)

type Files = {
  readonly dir: string;
  readonly adminPort: number;
  readonly adminSigningKey: string;
  readonly ageIdentity: string;
  readonly secretValues: readonly string[];
};

async function freePort(): Promise<number> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(),
  });
  const port = server.port ?? 0;
  await server.stop(true);
  return port;
}

async function writeFiles(dir: string): Promise<Files> {
  const adminPort = await freePort();
  const secrets = join(dir, "secrets");
  mkdirSync(secrets, { mode: 0o755 });
  const openaiKey = `sk-fake-${randomBytes(24).toString("hex")}`;
  const mistralKey = `fake-mistral-${randomBytes(24).toString("hex")}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const clientEmail = `stack-test@${VERTEX_PROJECT}.iam.gserviceaccount.example`;
  const serviceAccount = JSON.stringify({
    type: "service_account",
    project_id: VERTEX_PROJECT,
    private_key_id: randomBytes(20).toString("hex"),
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    client_email: clientEmail,
    token_uri: "http://fake-providers:8080/token",
  });
  // Readable by the container's user: the runbook's root-owned 440 files
  // need a host where the test may give them to group 65532.
  for (const [name, value] of [
    ["openai-api-key", openaiKey],
    ["mistral-api-key", mistralKey],
    ["google-service-account.json", serviceAccount],
  ] as const) {
    writeFileSync(join(secrets, name), `${value}\n`, { mode: 0o444 });
  }

  // The admin's key pair, made by the admin's image as the runbook says.
  const { ADMIN_SIGNING_KEY, ADMIN_PUBLIC_KEY } = Object.fromEntries(
    sh([
      "docker",
      "run",
      "--rm",
      "--entrypoint",
      "bun",
      IMAGES.admin,
      "apps/admin/src/signing-key-cli.ts",
    ])
      .stdout.split("\n")
      .filter((line) => /^ADMIN_[A-Z_]+=/.test(line))
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
  const adminSigningKey = must(ADMIN_SIGNING_KEY, "the admin's key pair");
  // The admin's secrets, in a directory of their own (ADR 0025).
  const adminSecrets = join(dir, "admin-secrets");
  mkdirSync(adminSecrets, { mode: 0o755 });
  writeFileSync(
    join(adminSecrets, "admin-signing-key"),
    `${adminSigningKey}\n`,
    {
      mode: 0o444,
    },
  );

  writeFileSync(
    join(dir, "gateway.env"),
    [
      "OPENAI_API_KEY_FILE=/run/secrets/metered/openai-api-key",
      "OPENAI_BASE_URL=http://fake-providers:8080/openai/v1",
      "MISTRAL_API_KEY_FILE=/run/secrets/metered/mistral-api-key",
      "MISTRAL_BASE_URL=http://fake-providers:8080/mistral",
      "GOOGLE_SERVICE_ACCOUNT_JSON_FILE=/run/secrets/metered/google-service-account.json",
      "VERTEX_LOCATION=eu",
      "VERTEX_API_VERSION=v1beta1",
      "VERTEX_BASE_URL=http://fake-providers:8080/vertex",
      // Shorter than the default 6 minutes, so the test sees a provider
      // that never answers cut off; longer than the gateway's 30-second idle
      // timeout, which a call with a valid key lifts.
      "UPSTREAM_TIMEOUT_MS=45000",
      `ADMIN_PUBLIC_KEY=${must(ADMIN_PUBLIC_KEY, "the admin's public key")}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  writeFileSync(
    join(dir, "admin.env"),
    [
      `ADMIN_ORIGIN=http://localhost:${adminPort}`,
      "ADMIN_SIGNING_KEY_FILE=/run/secrets/metered/admin-signing-key",
      "SMTP_HOST=127.0.0.1",
      "SMTP_PORT=2525",
      "SMTP_SECURITY=none",
      "MAIL_FROM=metered (stack test) <billing@operator.example>",
      "OPERATOR_EMAIL=operator@operator.example",
      "MODELS_DEV_MIRROR_URL=http://127.0.0.1:4315",
      // The ECB's file with a fictitious rate: the test never reaches the ECB.
      "ECB_RATES_URL=http://127.0.0.1:4317/eurofxref-daily.xml",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  writeFileSync(
    join(dir, "price-list.json"),
    readFileSync(join(root, "apps/gateway/prices/price-list.example.json")),
    { mode: 0o644 },
  );

  // The backups' age key pair, made in the tools image.
  const identity = sh([
    "docker",
    "run",
    "--rm",
    IMAGES.tools,
    "age-keygen",
  ]).stdout;
  const recipient = must(
    /# public key: (age1[0-9a-z]+)/.exec(identity)?.[1],
    "an age key pair",
  );
  writeFileSync(join(dir, "backup-recipients.txt"), `${recipient}\n`);
  mkdirSync(join(dir, "backups"), { mode: 0o777 });
  chmodSync(join(dir, "backups"), 0o777);

  composeEnv = {
    METERED_GATEWAY_IMAGE: IMAGES.gateway,
    METERED_ADMIN_IMAGE: IMAGES.admin,
    STACK_TEST_TOOLS_IMAGE: IMAGES.tools,
    GATEWAY_ENV_FILE: join(dir, "gateway.env"),
    GATEWAY_SECRETS_DIR: secrets,
    ADMIN_ENV_FILE: join(dir, "admin.env"),
    ADMIN_SECRETS_DIR: adminSecrets,
    PRICE_LIST_FILE: join(dir, "price-list.json"),
    APP_NETWORK,
    ADMIN_PORT: String(adminPort),
    FAKE_OPENAI_KEY: openaiKey,
    FAKE_MISTRAL_KEY: mistralKey,
    FAKE_VERTEX_PUBLIC_KEY: publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
    FAKE_VERTEX_CLIENT_EMAIL: clientEmail,
  };
  return {
    dir,
    adminPort,
    adminSigningKey,
    ageIdentity: identity,
    secretValues: [
      openaiKey,
      mistralKey,
      privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString()
        .split("\n")[1] ?? "",
    ],
  };
}

// ---------------------------------------------------------------------------
// The admin, through the browser

class Admin {
  constructor(
    readonly browser: Browser,
    readonly origin: string,
  ) {}

  /** A request from the admin's own page, with the session's CSRF token. */
  async request(
    method: "GET" | "POST",
    path: string,
    fields: Record<string, string> = {},
  ): Promise<{ status: number; path: string; text: string }> {
    const answer = await this.browser.evaluate<{
      status: number;
      path: string;
      text: string;
    }>(`(async () => {
      let init = {};
      if (${JSON.stringify(method)} === "POST") {
        const page = await (await fetch("/settings")).text();
        const csrf = /name="csrf-token" content="([^"]+)"/.exec(page)?.[1] ?? "";
        init = { method: "POST", body: new URLSearchParams({ csrf, ...${JSON.stringify(fields)} }) };
      }
      const r = await fetch(${JSON.stringify(path)}, init);
      const url = new URL(r.url);
      return { status: r.status, path: url.pathname + url.search, text: await r.text() };
    })()`);
    // A change that needs a recent passkey check: the operator gives it.
    if (method === "POST" && answer.path.startsWith("/reauth")) {
      await this.reauth(answer.path);
      return this.request(method, path, fields);
    }
    return answer;
  }

  get(path: string) {
    return this.request("GET", path);
  }

  post(path: string, fields: Record<string, string> = {}) {
    return this.request("POST", path, fields);
  }

  /** Text content of the elements of a page matching a selector. */
  async texts(path: string, selector: string): Promise<string[]> {
    return this.browser.evaluate<string[]>(`(async () => {
      const html = await (await fetch(${JSON.stringify(path)})).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      return [...doc.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent.replace(/\\s+/g, " ").trim());
    })()`);
  }

  async reauth(path: string) {
    await this.browser.navigate(`${this.origin}${path}`);
    await this.browser.waitFor(
      `document.body.hasAttribute("data-ready-reauth")`,
    );
    await this.browser.evaluate(
      `document.querySelector('button[data-action="reauth"]').click()`,
    );
    await this.browser.waitFor(`location.pathname !== "/reauth"`);
  }
}

// ---------------------------------------------------------------------------
// The journey

type Journey = {
  files: Files;
  admin: Admin;
  appKey: string;
  appSigner: RequestSigner;
  adminSigner: RequestSigner;
  clientId: number;
  copies: {
    debited: { copyRef: string; attempts: [string, string] };
    unknownCost: { copyRef: string; attemptRef: string };
  };
};

/** A request signed as `signer` (RFC 9421), with the headers given. */
function signed(
  signer: RequestSigner,
  method: "GET" | "POST",
  url: string,
  body?: string,
  headers: Record<string, string> = {},
): ProbeRequest {
  const bytes = new TextEncoder().encode(body ?? "");
  return {
    url,
    method,
    headers: {
      "content-type": "application/json",
      ...headers,
      ...signer.sign({ method, url, body: bytes }),
    },
    ...(body !== undefined && { body }),
  };
}

/** A request of the consuming app to the consumption API. */
function consumption(
  key: string,
  signer: RequestSigner,
  method: "GET" | "POST",
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): ProbeRequest {
  return signed(signer, method, `${GATEWAY}${path}`, body, {
    authorization: `Bearer ${key}`,
    ...headers,
  });
}

/** A request of the admin to the gateway's internal API. */
function internal(
  signer: RequestSigner,
  method: "GET" | "POST",
  path: string,
  body?: string,
): ProbeRequest {
  return signed(signer, method, `${INTERNAL}${path}`, body);
}

type Recorded = {
  cancelled: boolean;
  path: string;
  search: string;
  headers: Record<string, string> & { authorization?: string };
  bodySha256: string;
  responseSha256: string | null;
};

function upstreamRecords(): Recorded[] {
  return jsonOf<Recorded[]>(
    probeOne(CONTAINERS.providers, { url: "http://127.0.0.1:8080/records" }),
  );
}

function clearUpstreamRecords() {
  probeOne(CONTAINERS.providers, {
    url: "http://127.0.0.1:8080/records",
    method: "DELETE",
  });
}

type CallLine = {
  msg: string;
  app?: string;
  copyRef?: string;
  attemptRef?: string;
  provider?: string;
  model?: string | null;
  status?: number;
  outcome?: string;
  usageFound?: boolean;
  usageUnknown?: boolean;
  costMicroUsd?: number | null;
  priceListVersion?: string;
  inputTokens?: number;
  outputTokens?: number;
  units?: number;
  origin?: string;
  reason?: string;
  window?: string;
  internalPort?: number | null;
  openai?: boolean;
  gemini?: boolean;
  mistral?: boolean;
};

function gatewayLines(): CallLine[] {
  return logsOf(CONTAINERS.gateway)
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => {
      try {
        return JSON.parse(line) as CallLine;
      } catch {
        return { msg: "" };
      }
    });
}

const callLinesOf = (attemptRef: string) =>
  gatewayLines().filter(
    (line) => line.msg === "call" && line.attemptRef === attemptRef,
  );

async function eventually<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 75_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await Bun.sleep(2_000);
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);

function keyCli(args: string[]): Run {
  return sh([
    "docker",
    "exec",
    CONTAINERS.gateway,
    "bun",
    "apps/gateway/src/key-cli.ts",
    ...args,
  ]);
}

function addKey(app: string): { id: number; key: string } {
  const out = keyCli(["add", app]).stdout;
  return {
    id: Number(must(/Key id (\d+)/.exec(out)?.[1], "a key id")),
    key: must(/^(mtr_\S+)$/m.exec(out)?.[1], "an app key"),
  };
}

// ---------------------------------------------------------------------------

async function bringUp(files: Files) {
  step("Start the stack");
  sh(["docker", "network", "create", APP_NETWORK]);
  compose(["up", "-d", "--wait", "--wait-timeout", "120"]);
  check("gateway healthy", await waitHealthy(CONTAINERS.gateway));
  check("admin healthy", await waitHealthy(CONTAINERS.admin));
  const started = gatewayLines().find((l) => l.msg === "gateway started");
  check(
    "gateway started: providers from secret files, internal API, example price list",
    started?.openai === true &&
      started?.gemini === true &&
      started?.mistral === true &&
      started?.internalPort === 8081 &&
      started?.priceListVersion === "example-0",
    started,
  );
  check(
    "admin started",
    logsOf(CONTAINERS.admin).includes('"msg":"admin started"'),
  );
  const health = probe(CONTAINERS.client, [
    { url: `${GATEWAY}/healthz` },
    { url: "http://metered-gateway:8081/v1/usage/months" },
  ]);
  check(
    "gateway /healthz answers ok on the app network",
    health[0]?.status === 200 && health[0]?.body === "ok",
  );
  check(
    "the internal API is not on the app network",
    health[1]?.status === 0 && health[1]?.error !== null,
    health[1],
  );
  const adminHealth = await fetch(
    `http://127.0.0.1:${files.adminPort}/healthz`,
  ).then((r) => r.text());
  check(
    "admin /healthz answers ok on the host's loopback",
    adminHealth === "ok",
  );
}

function hardening(files: Files) {
  step("Container hardening, as declared");
  for (const [name, container, memory, pids] of [
    ["gateway", CONTAINERS.gateway, 1024 ** 3, 256],
    ["admin", CONTAINERS.admin, 256 * 1024 ** 2, 128],
  ] as const) {
    const host = inspect<{
      ReadonlyRootfs: boolean;
      CapDrop: string[] | null;
      SecurityOpt: string[] | null;
      Memory: number;
      PidsLimit: number;
      Ulimits: { Name: string; Soft: number; Hard: number }[] | null;
      PortBindings: Record<string, { HostIp: string; HostPort: string }[]>;
    }>(container, ".HostConfig");
    const user = inspect<string>(container, ".Config.User");
    check(`${name}: read-only root file system`, host.ReadonlyRootfs);
    check(`${name}: runs as 65532:65532`, user === "65532:65532", user);
    check(
      `${name}: every capability dropped, no new privileges`,
      (host.CapDrop ?? []).includes("ALL") &&
        (host.SecurityOpt ?? []).includes("no-new-privileges:true"),
    );
    check(
      `${name}: memory ${memory} and ${pids} processes at most`,
      host.Memory === memory && host.PidsLimit === pids,
      { memory: host.Memory, pids: host.PidsLimit },
    );
    check(
      `${name}: no core dump`,
      (host.Ulimits ?? []).some(
        (u) => u.Name === "core" && u.Soft === 0 && u.Hard === 0,
      ),
    );
    const write = sh(
      [
        "docker",
        "exec",
        container,
        "bun",
        "-e",
        "try { require('fs').writeFileSync('/written', 'x'); console.log('written') } catch (e) { console.log(e.code) }",
      ],
      { allowFailure: true },
    ).stdout.trim();
    check(`${name}: writing outside /data fails`, write === "EROFS", write);
    if (name === "gateway") {
      check(
        "gateway: no port published on the host",
        Object.keys(host.PortBindings ?? {}).length === 0,
        host.PortBindings,
      );
    } else {
      const bindings = Object.values(host.PortBindings ?? {}).flat();
      check(
        "admin: published on the host's loopback only",
        bindings.length === 1 &&
          bindings[0]?.HostIp === "127.0.0.1" &&
          bindings[0]?.HostPort === String(files.adminPort),
        bindings,
      );
    }
  }
  const env = inspect<string[]>(CONTAINERS.gateway, ".Config.Env").join("\n");
  check(
    "gateway: no provider secret in the container's environment",
    files.secretValues.every((secret) => !env.includes(secret)),
  );
  const adminEnv = inspect<string[]>(CONTAINERS.admin, ".Config.Env").join(
    "\n",
  );
  check(
    "admin: no signing key in the container's environment",
    !adminEnv.includes(files.adminSigningKey),
  );
  const internalNetwork = inspect<boolean>(`${PROJECT}_admin`, ".Internal");
  check("the admin network is internal", internalNetwork);
  const adminNetworks = Object.keys(
    inspect<Record<string, unknown>>(
      CONTAINERS.admin,
      ".NetworkSettings.Networks",
    ),
  ).sort();
  check(
    "admin: on its own networks only",
    adminNetworks.join(",") === `${PROJECT}_admin,${PROJECT}_admin-access`,
    adminNetworks,
  );
}

async function operatorSetup(files: Files, browser: Browser): Promise<Admin> {
  step("Operator: setup with a passkey, sign-out, sign-in");
  const origin = `http://localhost:${files.adminPort}`;
  const setup = sh([
    "docker",
    "exec",
    CONTAINERS.admin,
    "bun",
    "apps/admin/src/setup-cli.ts",
  ]).stdout;
  const token = must(
    /^([A-Za-z0-9_-]{43})$/m.exec(setup)?.[1],
    "a setup token",
  );
  await browser.navigate(`${origin}/`);
  check(
    "a new admin sends the operator to « Première mise en service »",
    (await browser.evaluate<string>("location.pathname")) === "/setup",
  );
  const shown = (selector: string) =>
    browser.evaluate<boolean>(
      `(() => { const element = document.querySelector(${JSON.stringify(selector)}); return element !== null && getComputedStyle(element).display !== "none"; })()`,
    );
  check(
    "the recovery codes are not shown before the passkey is enrolled",
    !(await shown('[data-role="recovery-codes"]')),
  );
  // The token, typed in, fetches the ceremony before the submit (Safari
  // calls WebAuthn only within the click): a valid one waits for it.
  const typeSetupToken = (setupToken: string) =>
    browser.evaluate(`(() => {
    const form = document.querySelector('form[data-action="setup"]');
    const field = form.querySelector('[name="setupToken"]');
    field.value = ${JSON.stringify(setupToken)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
    form.querySelector('[name="passkeyName"]').value = "Virtual authenticator";
  })()`);
  const submitSetup = () =>
    browser.evaluate(
      `document.querySelector('form[data-action="setup"]').requestSubmit()`,
    );
  await typeSetupToken("A".repeat(43));
  await submitSetup();
  await browser.waitFor(
    `!document.querySelector('form[data-action="setup"] [data-role="error"]').hidden`,
  );
  check(
    "a wrong setup token is named as the token, not the passkey",
    (
      await browser.evaluate<string>(
        `document.querySelector('form[data-action="setup"] [data-role="error"]').textContent`,
      )
    ).includes("jeton"),
  );
  await typeSetupToken(token);
  await browser.waitFor(`document.body.hasAttribute("data-ready-setup")`);
  await submitSetup();
  await browser.waitFor(
    `document.querySelectorAll('[data-role="codes"] li').length > 0`,
  );
  check(
    "once the passkey is enrolled, the codes show and the earlier error is gone",
    (await shown('[data-role="recovery-codes"]')) &&
      !(await shown('form[data-action="setup"] [data-role="error"]')),
  );
  const codes = await browser.evaluate<string[]>(
    `[...document.querySelectorAll('[data-role="codes"] li')].map((li) => li.textContent.trim())`,
  );
  check(
    "setup enrols the passkey and shows ten recovery codes",
    codes.length === 10,
  );
  const again = sh(
    ["docker", "exec", CONTAINERS.admin, "bun", "apps/admin/src/setup-cli.ts"],
    { allowFailure: true },
  );
  check("admin:setup refuses once a passkey is enrolled", again.code === 1);

  const admin = new Admin(browser, origin);
  await browser.navigate(`${origin}/`);
  await admin.post("/sign-out");
  await browser.navigate(`${origin}/`);
  check(
    "signed out, the admin asks for the passkey",
    (await browser.evaluate<string>("location.pathname")) === "/sign-in",
  );
  await browser.waitFor(`document.body.hasAttribute("data-ready-sign-in")`);
  await browser.evaluate(
    `document.querySelector('button[data-action="sign-in"]').click()`,
  );
  await browser.waitFor(`location.pathname === "/"`);
  check("sign-in with the passkey", true);

  await admin.post("/sign-out");
  const code = must(codes[0], "a recovery code");
  const recovered = await admin.post("/sign-in/recovery-code", { code });
  check(
    "a recovery code signs in, and asks for a new passkey",
    recovered.path === "/security?recovered=1",
    recovered.path,
  );
  const reused = await admin.post("/sign-in/recovery-code", { code });
  check("a recovery code works once", reused.status === 400);
  await browser.navigate(`${origin}/`);
  return admin;
}

async function operatorConfiguration(
  admin: Admin,
  appSigningPublicKey: string,
): Promise<number> {
  step("Operator: rate, signing key, client, price, invoice");
  // A new instance reads the ECB's rate at start (the fake's 1.25 USD a euro).
  const ecbRate = await eventually(
    async () => (await admin.get("/settings")).text,
    (page) => page.includes("BCE, taux du"),
    30_000,
  );
  check(
    "a new instance has the ECB's USD → EUR rate, without any input",
    ecbRate.includes("1 USD = 0,80 €") &&
      ecbRate.includes("Mode : <strong>automatique</strong>"),
  );
  let r = await admin.post("/settings/exchange-rates", { rate: "0.9" });
  check("USD → EUR rate set", r.path.includes("ok=rate-set"), r.path);
  check(
    "a rate set by hand switches to the manual mode",
    (await admin.get("/settings")).text.includes(
      "Mode : <strong>manuel</strong>",
    ),
  );
  r = await admin.post("/keys/signing-keys", {
    app: APP,
    publicKey: appSigningPublicKey,
  });
  check(
    "the app's signing key registered",
    r.path.includes("signing-key-added"),
    r.path,
  );
  r = await admin.post("/keys", { app: UI_APP });
  const uiKey = /(mtr_[A-Za-z0-9_-]{43})/.exec(r.text)?.[1] ?? "";
  // The key shown once names its number: the one to revoke below. The
  // apps overview above the keys lists the app too, so the page's first
  // revoke form after the app's name may be another app's key.
  const uiKeyId = must(
    new RegExp(`Clé n° (\\d+) de ${UI_APP}`).exec(r.text)?.[1],
    "the new key's number",
  );
  check("« Clés d'app » makes a key and shows it once", uiKey !== "");
  const uiCall = () =>
    probeOne(CONTAINERS.client, aiCall(PATHS.ocr, ocrBody(), uiKey)).status;
  // Its app is in no client: the key passes, the call does not (ADR 0032).
  check(
    "the new key passes the gateway, its app refused for want of a client",
    [403, 503].includes(uiCall()),
  );
  const keysPage = (await admin.get("/keys")).text;
  check(
    "the new key in « Clés d'app », with its revoke form, not shown again",
    new RegExp(
      `id="key-${uiKeyId}"(?:(?!</tr>)[\\s\\S])*?<code>${UI_APP}</code>(?:(?!</tr>)[\\s\\S])*?/keys/${uiKeyId}/revoke`,
    ).test(keysPage) && !keysPage.includes(uiKey),
  );
  r = await admin.post(`/keys/${uiKeyId}/revoke`);
  check(
    "revoked in « Clés d'app »",
    r.path.includes(`revoked=${uiKeyId}`),
    r.path,
  );
  check("a revoked key: 401 at once", uiCall() === 401);
  // « Nouveau client » sets the tariff with the client: no separate form.
  r = await admin.post("/clients", {
    name: "Client fictif",
    billingEmail: "billing@client.example",
    lowBalanceThreshold: "100",
    blockingThreshold: "0",
    costMultiple: "2.5",
    creditPrice: "0.5",
  });
  const clientId = Number(
    must(/^\/clients\/(\d+)\?ok=client-created/.exec(r.path)?.[1], "a client"),
  );
  check("client created", clientId > 0);
  const tariff = await admin.browser.evaluate<{
    costMultiple: string;
    creditPrice: string;
  }>(`(async () => {
    const html = await (await fetch("/clients/${clientId}/settings")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const value = (name) => doc.querySelector(\`[name="\${name}"]\`)?.value ?? "";
    return { costMultiple: value("costMultiple"), creditPrice: value("creditPrice") };
  })()`);
  check(
    "client's price set, in « Paramètres »",
    tariff.costMultiple.replace(",", ".").startsWith("2.5") &&
      tariff.creditPrice.replace(",", ".").startsWith("0.5"),
    tariff,
  );
  r = await admin.post(`/clients/${clientId}/apps`, { app: APP });
  check(
    "app attached to the client",
    r.path.includes("ok=app-attached"),
    r.path,
  );
  // The capped key's app spends too: the gateway refuses an app in no client.
  r = await admin.post(`/clients/${clientId}/apps`, { app: CAPPED_APP });
  check(
    "the capped app attached to the client",
    r.path.includes("ok=app-attached"),
    r.path,
  );
  // The client's « Apps » tab makes a key for one of its apps, shows it
  // once, and revokes it.
  r = await admin.post(`/clients/${clientId}/apps/${APP}/app-keys`);
  const tabKey = /(mtr_[A-Za-z0-9_-]{43})/.exec(r.text)?.[1] ?? "";
  const tabKeyId = must(
    new RegExp(`Clé n° (\\d+) de ${APP}`).exec(r.text)?.[1],
    "the tab's new key's number",
  );
  check(
    "the client's « Apps » tab makes a key and shows it once",
    r.path === `/clients/${clientId}/apps?ok=app-key-created` &&
      tabKey !== "" &&
      !(await admin.get(`/clients/${clientId}/apps`)).text.includes(tabKey),
    r.path,
  );
  // A route the gateway does not relay: the key is checked first, and
  // nothing reaches a provider or the usage records.
  const tabCall = () =>
    probeOne(CONTAINERS.client, aiCall("/openai/chat/completions", {}, tabKey))
      .status;
  check("the tab's key passes the gateway", tabCall() === 404);
  r = await admin.post(`/clients/${clientId}/app-keys/${tabKeyId}/revoke`);
  check(
    "revoked in the client's « Apps » tab",
    r.path === `/clients/${clientId}/apps?ok=app-key-revoked`,
    r.path,
  );
  check("the tab's revoked key: 401 at once", tabCall() === 401);
  r = await admin.post(`/clients/${clientId}/invoices`, {
    number: "F-STACK-0001",
    issuedOn: daysAgo(40),
    amount: "500",
    credits: "1000",
  });
  check(
    "invoice recorded 40 days ago: its 1000 credits granted",
    r.path.includes("ok=invoice-recorded"),
    r.path,
  );
  return clientId;
}

function relayChecks(appKey: string) {
  step("Consuming app: calls relayed unchanged and metered");
  clearUpstreamRecords();
  const refs = { copyRef: newRef("copy"), attemptRef: newRef("try") };
  const calls = [
    aiCall(PATHS.responses, responsesBody(), appKey, refs),
    aiCall(
      PATHS.responses,
      responsesBody("ok", { stream: true }),
      appKey,
      refs,
    ),
    aiCall(PATHS.gemini, geminiBody(), appKey, refs, "x-goog-api-key"),
    aiCall(PATHS.geminiStream, geminiBody(), appKey, refs),
    aiCall(PATHS.ocr, ocrBody(), appKey, refs),
    aiCall(
      PATHS.openaiEmbeddings,
      { model: MODELS.openaiEmbedding, input: scenario("ok") },
      appKey,
      refs,
    ),
    aiCall(
      PATHS.mistralEmbeddings,
      { model: MODELS.mistralEmbedding, input: [scenario("ok")] },
      appKey,
      refs,
    ),
  ];
  const answers = probe(CONTAINERS.client, calls);
  const records = upstreamRecords();
  const names = [
    "OpenAI Responses",
    "OpenAI Responses stream",
    "Gemini generateContent (x-goog-api-key)",
    "Gemini stream (alt=sse)",
    "Mistral OCR",
    "OpenAI embeddings",
    "Mistral embeddings",
  ];
  answers.forEach((answer, i) => {
    check(`${names[i]}: 200`, answer.status === 200, {
      status: answer.status,
      body: answer.body.slice(0, 300),
    });
  });
  check(
    "each relayed response carries the client's live balance, no metered error",
    answers.every(
      (answer) =>
        /^-?\d+$/.test(answer.headers["x-metered-balance"] ?? "") &&
        answer.headers["x-metered-version"] !== undefined &&
        answer.headers["x-metered-error"] === undefined,
    ),
    answers.map((answer) => answer.headers),
  );
  check(
    "each call reached its provider once, on its own path",
    records.map((r) => r.path + r.search).join(" ") ===
      [
        "/openai/v1/responses",
        "/openai/v1/responses",
        `/vertex/v1beta1/projects/${VERTEX_PROJECT}/locations/eu/publishers/google/models/${MODELS.gemini}:generateContent`,
        `/vertex/v1beta1/projects/${VERTEX_PROJECT}/locations/eu/publishers/google/models/${MODELS.gemini}:streamGenerateContent?alt=sse`,
        "/mistral/v1/ocr",
        "/openai/v1/embeddings",
        "/mistral/v1/embeddings",
      ].join(" "),
    records.map((r) => r.path + r.search),
  );
  check(
    "request bodies reach the providers byte for byte (store: false untouched)",
    records.length === calls.length &&
      records.every(
        (record, i) => record.bodySha256 === answers[i]?.requestSha256,
      ),
  );
  check(
    "response bodies reach the app byte for byte, streams included",
    records.every(
      (record, i) => record.responseSha256 === answers[i]?.bodySha256,
    ),
  );
  const first = jsonOf<{ store?: unknown }>(must(answers[0], "an answer"));
  check("the provider saw store: false", first.store === false);
  const allowed = new Set([
    "authorization",
    "content-type",
    "accept",
    "host",
    "content-length",
    "user-agent",
    "accept-encoding",
    "connection",
  ]);
  const extra = records.flatMap((r) =>
    Object.keys(r.headers).filter((name) => !allowed.has(name)),
  );
  check(
    "no other header reaches the providers (refs, app key, SDK headers)",
    extra.length === 0,
    extra,
  );
  check(
    "the app key never reaches a provider",
    records.every((r) => !JSON.stringify(r.headers).includes(appKey)),
  );
  check(
    "the app's user agent stays at the gateway",
    records.every((r) => r.headers["user-agent"] !== "sample-app/1.0"),
  );
  check(
    "Vertex AI gets a token of the service account, not a key",
    records
      .filter((r) => r.path.startsWith("/vertex/"))
      .every((r) =>
        /^Bearer ya29\.fake-\d+$/.test(r.headers.authorization ?? ""),
      ),
  );
  const responseHeaders = new Set(
    answers.flatMap((answer) => Object.keys(answer.headers)),
  );
  check(
    "the provider's organisation, project, rate limits and cookies stay at the gateway",
    [
      "openai-organization",
      "openai-project",
      "x-ratelimit-remaining-requests",
      "set-cookie",
      "openai-processing-ms",
    ].every((name) => !responseHeaders.has(name)) &&
      answers.every((a) => a.headers["x-request-id"]?.startsWith("req_fake_")),
    [...responseHeaders],
  );
  const stream = must(answers[1], "a stream");
  check(
    "a stream is relayed as it comes, not buffered",
    stream.firstByteMs !== null && stream.totalMs - stream.firstByteMs > 500,
    { firstByteMs: stream.firstByteMs, totalMs: stream.totalMs },
  );

  const lines = callLinesOf(refs.attemptRef);
  const costs = lines.map((line) => line.costMicroUsd);
  check(
    "one call line per call, with its refs, usage found and its cost",
    lines.length === 7 &&
      lines.every(
        (l) =>
          l.app === APP &&
          l.copyRef === refs.copyRef &&
          l.usageFound === true &&
          l.usageUnknown === false &&
          l.priceListVersion === "example-0",
      ),
    lines,
  );
  check(
    "costs at the example price list (OpenAI dated alias, Gemini eu, OCR pages, embeddings)",
    JSON.stringify(costs) ===
      JSON.stringify([
        EXAMPLE_COSTS.responses,
        EXAMPLE_COSTS.responses,
        EXAMPLE_COSTS.gemini,
        EXAMPLE_COSTS.gemini,
        EXAMPLE_COSTS.ocr,
        EXAMPLE_COSTS.openaiEmbeddings,
        EXAMPLE_COSTS.mistralEmbeddings,
      ]),
    costs,
  );
  check(
    "the providers answered compressed, as their servers do",
    records.every((r) => (r.headers["accept-encoding"] ?? "").includes("gzip")),
  );
  check(
    "usage counters as the providers reported them",
    lines[0]?.inputTokens === FAKE_USAGE.openaiResponses.input &&
      lines[2]?.outputTokens ===
        FAKE_USAGE.gemini.candidates + FAKE_USAGE.gemini.thoughts &&
      lines[4]?.units === FAKE_USAGE.mistralOcr.pages,
  );

  // A Gemini stream without alt=sse, one JSON array; a scanned document of
  // 12 MB, as an OCR of many pages sends it.
  clearUpstreamRecords();
  const big = {
    model: MODELS.ocr,
    document: {
      type: "document_url",
      document_url: `data:application/pdf;base64,${randomBytes(9 * 1024 * 1024).toString("base64")}`,
    },
  };
  const more = [
    aiCall(PATHS.geminiStreamJson, geminiBody(), appKey, refs),
    aiCall(PATHS.ocr, big, appKey, refs),
  ];
  const [array, document] = probe(CONTAINERS.client, more);
  const moreRecords = upstreamRecords();
  const moreLines = callLinesOf(refs.attemptRef).slice(-2);
  check(
    "a Gemini stream as one JSON array: relayed and metered",
    array?.status === 200 &&
      moreRecords[0]?.responseSha256 === array.bodySha256 &&
      moreLines[0]?.costMicroUsd === EXAMPLE_COSTS.gemini,
    { status: array?.status, line: moreLines[0] },
  );
  check(
    "a 12 MB document reaches the provider byte for byte and is metered",
    document?.status === 200 &&
      moreRecords[1]?.bodySha256 === document.requestSha256 &&
      moreLines[1]?.costMicroUsd === EXAMPLE_COSTS.ocr,
    { status: document?.status, body: document?.body.slice(0, 200) },
  );
}

function refusalChecks(appKey: string, cappedKey: string) {
  step("Consuming app: refusals, nothing forwarded");
  clearUpstreamRecords();
  const copyRef = newRef("copy");
  const cases: [string, ProbeRequest, number, string][] = [
    [
      "a lone copy ref",
      aiCall(PATHS.responses, responsesBody(), appKey, { copyRef }),
      400,
      "invalid_usage_ref",
    ],
    [
      "a lone attempt ref",
      aiCall(PATHS.responses, responsesBody(), appKey, {
        attemptRef: newRef("try"),
      }),
      400,
      "invalid_usage_ref",
    ],
    [
      "a ref too short",
      aiCall(PATHS.responses, responsesBody(), appKey, {
        copyRef: "short",
        attemptRef: newRef("try"),
      }),
      400,
      "invalid_usage_ref",
    ],
    [
      "a wrong app key",
      aiCall(PATHS.responses, responsesBody(), `mtr_${"A".repeat(43)}`),
      401,
      "invalid_app_key",
    ],
    [
      "an unknown route",
      aiCall("/openai/chat/completions", {}, appKey),
      404,
      "unknown_route",
    ],
    [
      "background: true",
      aiCall(
        PATHS.responses,
        responsesBody("ok", { background: true }),
        appKey,
      ),
      400,
      "unsupported_option",
    ],
    [
      "a hosted tool",
      aiCall(
        PATHS.responses,
        responsesBody("ok", { tools: [{ type: "web_search" }] }),
        appKey,
      ),
      400,
      "unsupported_tool",
    ],
    [
      "a query on a Gemini call",
      aiCall(`${PATHS.gemini}?fields=candidates`, geminiBody(), appKey),
      400,
      "unsupported_query",
    ],
    [
      "a model the key may not use",
      aiCall(
        PATHS.responses,
        { ...responsesBody(), model: "example-openai-other-model" },
        appKey,
      ),
      403,
      "model_not_allowed",
    ],
    [
      "an operation the key may not use",
      aiCall(PATHS.ocr, ocrBody(), cappedKey),
      403,
      "operation_not_allowed",
    ],
  ];
  const answers = probe(
    CONTAINERS.client,
    cases.map(([, request]) => request),
  );
  cases.forEach(([name, , status, type], i) => {
    const answer = must(answers[i], "an answer");
    const error = jsonOf<{ error?: { type?: string } }>(answer).error?.type;
    check(
      `${name}: ${status} ${type}`,
      answer.status === status && error === type,
      {
        status: answer.status,
        error,
      },
    );
  });
  check("no refused call reached a provider", upstreamRecords().length === 0);
  const noRefs = probeOne(
    CONTAINERS.client,
    aiCall(PATHS.responses, responsesBody(), appKey),
  );
  const internalLine = gatewayLines()
    .filter((l) => l.msg === "call")
    .at(-1);
  check(
    "a call with neither ref is metered under internal",
    noRefs.status === 200 &&
      internalLine?.copyRef === "internal" &&
      internalLine?.attemptRef === "internal",
    internalLine,
  );
}

async function providerBehaviourChecks(appKey: string) {
  step("Providers that misbehave: missing usage, errors, slow, silent, cut");
  const refs = { copyRef: newRef("copy"), attemptRef: newRef("try") };
  const answers = probe(CONTAINERS.client, [
    aiCall(PATHS.responses, responsesBody("no-usage"), appKey, refs),
    aiCall(PATHS.responses, responsesBody("rate-limited"), appKey, refs),
    // Silent for 35 s, as a long reasoning or OCR call: longer than the
    // gateway's 30-second idle timeout of connections.
    aiCall(PATHS.ocr, ocrBody("slow stack-delay:35000"), appKey, refs),
    aiCall(PATHS.responses, responsesBody("hang"), appKey, refs),
    aiCall(
      PATHS.responses,
      responsesBody("cut", { stream: true }),
      appKey,
      refs,
    ),
    {
      ...aiCall(
        PATHS.responses,
        responsesBody("ok", { stream: true }),
        appKey,
        refs,
      ),
      abortAfterFirstByte: true,
    },
  ]);
  await Bun.sleep(500);
  const lines = callLinesOf(refs.attemptRef);
  const [noUsage, limited, slow, hang, cut, left] = answers;
  check(
    "a success without usage: relayed, recorded with an unknown cost",
    noUsage?.status === 200 &&
      lines[0]?.usageUnknown === true &&
      lines[0]?.costMicroUsd === null,
    lines[0],
  );
  check(
    "a provider's 429: relayed with retry-after, recorded at no cost",
    limited?.status === 429 &&
      limited.headers["retry-after"] === "2" &&
      lines[1]?.status === 429 &&
      lines[1]?.costMicroUsd === 0,
    lines[1],
  );
  check(
    "a provider silent for 35 s: answered and metered",
    slow?.status === 200 &&
      slow.totalMs >= 35_000 &&
      lines[2]?.costMicroUsd === EXAMPLE_COSTS.ocr,
    lines[2],
  );
  check(
    "a provider that never answers: 504 at UPSTREAM_TIMEOUT_MS, usage unknown",
    hang?.status === 504 &&
      lines[3]?.outcome === "timeout" &&
      lines[3]?.usageUnknown === true,
    { status: hang?.status, line: lines[3] },
  );
  check(
    "a stream cut by the provider: the app sees it cut, usage unknown",
    cut?.status === 200 &&
      cut.error !== null &&
      lines[4]?.outcome === "upstream_error" &&
      lines[4]?.usageUnknown === true,
    { error: cut?.error, line: lines[4] },
  );
  check(
    "an app that stops reading a stream: the provider's stream is cancelled, usage unknown",
    left?.status === 200 &&
      upstreamRecords().at(-1)?.cancelled === true &&
      lines[5]?.outcome === "aborted" &&
      lines[5]?.usageUnknown === true,
    { line: lines[5], record: upstreamRecords().at(-1) },
  );
  check(
    "each misbehaviour logged by its kind",
    gatewayLines().some((l) => l.msg === "usage unknown") &&
      gatewayLines().some((l) => l.msg === "provider stream cut"),
  );
}

async function reportsAndDebits(j: Omit<Journey, "copies">) {
  step("Consuming app: attempts, report, every completed call debited");
  const { appKey, appSigner } = j;
  const copyRef = newRef("copy");
  const attempts: [string, string] = [newRef("try"), newRef("try")];
  const [first, second] = attempts;
  // Attempt 1: OpenAI and Gemini; attempt 2: OpenAI, Gemini and OCR.
  probe(CONTAINERS.client, [
    aiCall(PATHS.responses, responsesBody(), appKey, {
      copyRef,
      attemptRef: first,
    }),
    aiCall(PATHS.gemini, geminiBody(), appKey, { copyRef, attemptRef: first }),
    aiCall(PATHS.responses, responsesBody(), appKey, {
      copyRef,
      attemptRef: second,
    }),
    aiCall(PATHS.gemini, geminiBody(), appKey, { copyRef, attemptRef: second }),
    aiCall(PATHS.ocr, ocrBody(), appKey, { copyRef, attemptRef: second }),
  ]);
  const finishedAt = new Date().toISOString();
  const report = (attemptRef: string, at = finishedAt) =>
    JSON.stringify({ copyRef, attemptRef, finishedAt: at });
  const post = (body: string, key: string | null = copyRef) =>
    consumption(
      appKey,
      appSigner,
      "POST",
      CONSUMPTION_API_PATHS.consumptions,
      body,
      key === null ? {} : { "idempotency-key": key },
    );
  const answers = probe(CONTAINERS.client, [
    post(report(second)),
    post(report(second)),
    post(report(first)),
    post(report(second), null),
    post(
      JSON.stringify({ copyRef, attemptRef: second, finishedAt, label: "x" }),
    ),
  ]);
  const [created, replayed, conflict, noKey, extraField] = answers;
  check("report: 201 with the receipt", created?.status === 201, created?.body);
  check(
    "the same report again: the same 201 and receipt",
    replayed?.status === 201 && replayed.body === created?.body,
  );
  check(
    "the copy reported with another attempt: 409 idempotency_key_reused",
    conflict?.status === 409,
  );
  check(
    "a report without Idempotency-Key: 400 invalid_idempotency_key",
    noKey?.status === 400 && noKey.body.includes("invalid_idempotency_key"),
  );
  check(
    "a report with anything else: 400 invalid_consumption_report",
    extraField?.status === 400 &&
      extraField.body.includes("invalid_consumption_report"),
  );
  const unknownAttempt = JSON.stringify({
    copyRef: newRef("copy"),
    attemptRef: newRef("try"),
    finishedAt,
  });
  const parsed = JSON.parse(unknownAttempt) as { copyRef: string };
  const noCallsAnswer = probeOne(
    CONTAINERS.client,
    consumption(
      appKey,
      appSigner,
      "POST",
      CONSUMPTION_API_PATHS.consumptions,
      unknownAttempt,
      { "idempotency-key": parsed.copyRef },
    ),
  );
  check(
    "a report of an attempt without calls: 422 attempt_without_calls",
    noCallsAnswer.status === 422,
  );
  const reported = gatewayLines().find(
    (l) => l.msg === "consumption reported" && l.copyRef === copyRef,
  );
  check(
    "the report holds the last attempt's cost only",
    reported?.costMicroUsd ===
      EXAMPLE_COSTS.responses + EXAMPLE_COSTS.gemini + EXAMPLE_COSTS.ocr,
    reported,
  );

  const month = thisMonth();
  const statement = await eventually(
    () =>
      jsonOf<{
        lines?: { copyRef: string; debitedHundredths: number | null }[];
      }>(
        probeOne(
          CONTAINERS.client,
          consumption(
            appKey,
            appSigner,
            "GET",
            `${CONSUMPTION_API_PATHS.statement}?month=${month}`,
          ),
        ),
      ),
    (s) =>
      s.lines?.find((l) => l.copyRef === copyRef)?.debitedHundredths != null,
  );
  const line = statement.lines?.find((l) => l.copyRef === copyRef);
  // Both attempts' calls (ADR 0039): 720 000 µUSD × 0.9 EUR/USD × 2.5 /
  // 0.50 EUR = 3.24 credits, rounded at each sync that read some of them.
  check(
    "the admin debits the copy's completed calls, whichever attempt",
    (line?.debitedHundredths ?? 0) >= 323 &&
      (line?.debitedHundredths ?? 0) <= 325,
    line,
  );
  const exported = await j.admin.get(
    `/clients/${j.clientId}/statement/export?month=${month}`,
  );
  // A CSV for a French spreadsheet: `;` between fields, decimal commas.
  const row = exported.text.split("\r\n").find((l) => l.includes(copyRef));
  const cells = row?.split(";") ?? [];
  check(
    "the client's statement: the copy on one line, 5 calls, 0,720000 USD, at the rate and price in force",
    cells[4] === "5" &&
      cells[6] === "0,720000" &&
      cells[7] === "0,900000" &&
      cells[9] === "2,500" &&
      cells[10] === "0,500000",
    cells,
  );
  return {
    copyRef,
    attempts,
    debitedHundredths: line?.debitedHundredths ?? 0,
  };
}

async function balanceOf(j: Omit<Journey, "copies">) {
  return jsonOf<{
    balanceHundredths?: number;
    pendingReports?: number;
    version?: number;
  }>(
    probeOne(
      CONTAINERS.client,
      consumption(j.appKey, j.appSigner, "GET", CONSUMPTION_API_PATHS.balance),
    ),
  );
}

/**
 * The live balance once every call is debited and the client state that
 * holds the debits reached the gateway: the same twice, a tick apart.
 */
async function settledBalance(j: Omit<Journey, "copies">) {
  let last = "";
  const read = await eventually(
    async () => {
      const balance = await balanceOf(j);
      const same = JSON.stringify(balance) === last;
      last = JSON.stringify(balance);
      return { balance, same };
    },
    ({ balance, same }) => same && balance.pendingReports === 0,
  );
  return read.balance;
}

/** Hundredths of a credit the stack's client pays for micro-dollars: 4.5 a dollar. */
const creditsOfCost = (costMicroUsd: number) => (costMicroUsd * 450) / 1e6;

async function unknownCost(j: Omit<Journey, "copies">) {
  step("A copy of unknown cost: en attente, then « Débiter au coût connu »");
  // The copies waiting for their known cost: those of earlier calls of
  // unknown usage may wait already, since every completed call is debited.
  const waitingCopies = async () =>
    (await j.admin.texts(`/clients/${j.clientId}`, ".notice-warn"))
      .map((t) => /(\d+) copies?, des appels n'ont pas de coût connu/.exec(t))
      .reduce((sum, match) => sum + Number(match?.[1] ?? 0), 0);
  const waitingBefore = await waitingCopies();
  const copyRef = newRef("copy");
  const attemptRef = newRef("try");
  probe(CONTAINERS.client, [
    aiCall(PATHS.responses, responsesBody(), j.appKey, { copyRef, attemptRef }),
    aiCall(PATHS.responses, responsesBody("no-usage"), j.appKey, {
      copyRef,
      attemptRef,
    }),
  ]);
  const report = JSON.stringify({
    copyRef,
    attemptRef,
    finishedAt: new Date().toISOString(),
  });
  const answer = probeOne(
    CONTAINERS.client,
    consumption(
      j.appKey,
      j.appSigner,
      "POST",
      CONSUMPTION_API_PATHS.consumptions,
      report,
      { "idempotency-key": copyRef },
    ),
  );
  check("the report is accepted", answer.status === 201);
  // Waiting once the admin has read this copy's calls.
  await eventually(waitingCopies, (count) => count > waitingBefore);
  const waiting = await j.admin.texts(`/clients/${j.clientId}`, ".notice-warn");
  check(
    "the client's page shows it waiting, with « Débiter au coût connu »",
    waiting.some((t) => t.includes("pas de coût connu") && t.includes(APP)),
    waiting,
  );
  const accepted = await j.admin.post(
    `/clients/${j.clientId}/accept-known-cost`,
  );
  check(
    "« Débiter au coût connu »",
    accepted.path.includes("ok=known-cost-accepted"),
    accepted.path,
  );
  const line = await eventually(
    async () =>
      jsonOf<{
        lines?: { copyRef: string; debitedHundredths: number | null }[];
      }>(
        probeOne(
          CONTAINERS.client,
          consumption(
            j.appKey,
            j.appSigner,
            "GET",
            `${CONSUMPTION_API_PATHS.statement}?month=${thisMonth()}`,
          ),
        ),
      ).lines?.find((l) => l.copyRef === copyRef),
    (l) => l?.debitedHundredths != null,
  );
  // 342 000 µUSD known × 0.9 × 2.5 / 0.50 = 1.539 credits.
  check(
    "debited at its known cost",
    line?.debitedHundredths === 154 || line?.debitedHundredths === 153,
    line,
  );
  return { copyRef, attemptRef };
}

async function corrections(
  j: Omit<Journey, "copies">,
  copy: { copyRef: string; debitedHundredths: number },
) {
  step("Corrections: refund, credit note, reminders");
  const { copyRef } = copy;
  // Every call debited and its client state sent back to the gateway;
  // no call since, so the live balance is the ledger's.
  const before = (await settledBalance(j)).balanceHundredths ?? 0;
  const expected = before + copy.debitedHundredths - 2_000;
  // The copy's debits, one per sync that read its calls: each given back.
  const movements = await j.admin.browser.evaluate<string[]>(`(async () => {
    const html = await (await fetch("/clients/${j.clientId}/ledger")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return [...doc.querySelectorAll("tbody tr")].filter((tr) => tr.textContent.includes(${JSON.stringify(copyRef)}) && tr.querySelector('[name="movementId"]')).map((tr) => tr.querySelector('[name="movementId"]').value);
  })()`);
  const movement = must(movements[0], "the copy's debit in the ledger");
  const refunds = [];
  for (const movementId of movements) {
    refunds.push(
      await j.admin.post(`/clients/${j.clientId}/refunds`, {
        movementId,
        note: "Copie refaite à la demande (fictif).",
      }),
    );
  }
  check(
    "refund of the copy's debits",
    refunds.every((refund) => refund.path.includes("ok=refunded")),
    refunds.map((refund) => refund.path),
  );
  const again = await j.admin.post(`/clients/${j.clientId}/refunds`, {
    movementId: movement,
    note: "Deux fois.",
  });
  check(
    "the same debit cannot be refunded twice",
    again.path.includes("error=refund-refused"),
  );
  const creditNote = await j.admin.post(`/clients/${j.clientId}/credit-notes`, {
    number: "AV-STACK-0001",
    issuedOn: today(),
    amount: "10",
    credits: "20",
    note: "Avoir fictif.",
  });
  check(
    "credit note recorded",
    creditNote.path.includes("ok=credit-note-recorded"),
    creditNote.path,
  );
  const after = await eventually(
    () => balanceOf(j),
    (b) => b.balanceHundredths === expected,
  );
  const refunded = await eventually(
    async () =>
      jsonOf<{
        lines?: { copyRef: string; refunded: boolean }[];
      }>(
        probeOne(
          CONTAINERS.client,
          consumption(
            j.appKey,
            j.appSigner,
            "GET",
            `${CONSUMPTION_API_PATHS.statement}?month=${thisMonth()}`,
          ),
        ),
      ).lines?.find((l) => l.copyRef === copyRef),
    (l) => l?.refunded === true,
  );
  check(
    "the app's statement shows the copy refunded",
    refunded?.refunded === true,
  );
  check(
    "the balance the app reads: + the refund − the credit note",
    after.balanceHundredths === expected,
    { before, after, expected },
  );

  const reminderMail = await mailTo(
    "billing@client.example",
    "Facture F-STACK-0001 : paiement en attente",
  );
  check(
    "the 30-day reminder of the unpaid invoice mailed to the client, copied to the operator",
    reminderMail?.to.includes("operator@operator.example") === true,
    reminderMail,
  );
  const reminders = await j.admin.texts(
    `/clients/${j.clientId}/billing`,
    ".panel tbody tr",
  );
  check(
    "the client's « Facturation » tab lists the reminder and when it was sent",
    reminders.some((t) => t.includes("F-STACK-0001") && /\d{2}:\d{2}/.test(t)),
    reminders,
  );
  const invoiceId = await j.admin.browser.evaluate<
    string | null
  >(`(async () => {
    const html = await (await fetch("/clients/${j.clientId}/billing")).text();
    return /\\/invoices\\/(\\d+)\\/paid/.exec(html)?.[1] ?? null;
  })()`);
  const paid = await j.admin.post(
    `/clients/${j.clientId}/invoices/${must(invoiceId, "the invoice")}/paid`,
    { paidOn: today() },
  );
  check(
    "invoice marked paid",
    paid.path.includes("ok=invoice-paid"),
    paid.path,
  );

  const testMail = await j.admin.post("/settings/test-mail");
  check(
    "« Réglages »: the test mail leaves",
    testMail.path.includes("ok=mail-sent") &&
      (await mailTo("operator@operator.example", "metered : mail de test")) !==
        null,
    testMail.path,
  );
  const idempotencyKey = randomBytes(16).toString("base64url");
  const adjustment = {
    credits: "-900",
    note: "Ajustement fictif.",
    idempotencyKey,
  };
  const adjusted = await j.admin.post(
    `/clients/${j.clientId}/adjustments`,
    adjustment,
  );
  const replayed = await j.admin.post(
    `/clients/${j.clientId}/adjustments`,
    adjustment,
  );
  check(
    "an adjustment, sent twice, counts once",
    adjusted.path.includes("ok=adjusted") &&
      replayed.path.includes("ok=adjustment-replayed"),
    [adjusted.path, replayed.path],
  );
  const low = await eventually(
    () => balanceOf(j),
    (b) => b.balanceHundredths === expected - 90_000,
  );
  check(
    "the app reads the adjusted balance",
    low.balanceHundredths === expected - 90_000,
    low,
  );
  check(
    "below its threshold, the client gets the low-balance mail",
    (await mailTo("billing@client.example", "Solde de crédits bas")) !== null,
  );
}

/**
 * The balance alerts follow the live balance (ADR 0033): calls the app
 * never reports, as those of a copy the gateway stopped mid-way, take it
 * under the blocking threshold, and the mail goes before any debit.
 */
async function liveBalanceAlerts(j: Omit<Journey, "copies">) {
  step("Balance alerts on the live balance: threshold reached, restored");
  const live = (await settledBalance(j)).balanceHundredths ?? 0;
  // One hundredth under the live balance: one call takes it past.
  // « Paramètres » sends the whole form: the tariff as it stands, and an
  // alert threshold kept above the blocking one.
  const setThreshold = (hundredths: number) =>
    j.admin.post(`/clients/${j.clientId}/settings`, {
      name: "Client fictif",
      billingEmail: "billing@client.example",
      lowBalanceThreshold: (Math.max(10_000, hundredths + 100) / 100).toFixed(
        2,
      ),
      blockingThreshold: (hundredths / 100).toFixed(2),
      costMultiple: "2.5",
      creditPrice: "0.5",
      notes: "",
      active: "yes",
    });
  const raised = await setThreshold(live - 1);
  check(
    "a blocking threshold just under the live balance",
    raised.path.includes("ok=settings-saved"),
    raised.path,
  );
  await eventually(
    async () =>
      jsonOf<{ thresholdHundredths?: number }>(
        probeOne(
          CONTAINERS.client,
          consumption(
            j.appKey,
            j.appSigner,
            "GET",
            CONSUMPTION_API_PATHS.balance,
          ),
        ),
      ),
    (b) => b.thresholdHundredths === live - 1,
  );
  const refs = { copyRef: newRef("copy"), attemptRef: newRef("try") };
  const [spent, refused] = probe(CONTAINERS.client, [
    aiCall(PATHS.responses, responsesBody(), j.appKey, refs),
    aiCall(PATHS.responses, responsesBody(), j.appKey, refs),
  ]);
  check(
    "a call past the threshold, never reported, then 402 credits_exhausted",
    spent?.status === 200 &&
      refused?.status === 402 &&
      refused.body.includes("credits_exhausted"),
    [spent?.status, refused?.status],
  );
  check(
    "the client gets the threshold-reached mail, before any debit",
    (await mailTo("billing@client.example", "Seuil de crédits atteint")) !==
      null,
  );
  const lowered = await setThreshold(0);
  check(
    "the blocking threshold back to 0",
    lowered.path.includes("ok=settings-saved"),
    lowered.path,
  );
  check(
    "the client gets the credits-restored mail",
    (await mailTo("billing@client.example", "Crédits rétablis")) !== null,
  );
}

type Mail = { to: string[]; subject: string };

/** The first mail to an address whose subject holds a text, once it came. */
async function mailTo(address: string, subject: string): Promise<Mail | null> {
  const find = (mails: Mail[]) =>
    mails.find((m) => m.to.includes(address) && m.subject.includes(subject));
  const mails = await eventually(
    () =>
      jsonOf<Mail[]>(
        probeOne(CONTAINERS.adminFakes, {
          url: "http://127.0.0.1:4316/mails",
        }),
      ),
    (m) => find(m) !== undefined,
  );
  return find(mails) ?? null;
}

function safetyCaps(cappedKey: string) {
  step("Safety cap: 429 once the day's cap is spent");
  const answers = probe(CONTAINERS.client, [
    aiCall(PATHS.responses, responsesBody(), cappedKey),
    aiCall(PATHS.responses, responsesBody(), cappedKey),
  ]);
  check("the first call within the cap: 200", answers[0]?.status === 200);
  check(
    "the next one: 429 safety_cap_reached",
    answers[1]?.status === 429 &&
      answers[1].body.includes("safety_cap_reached"),
    answers[1]?.body,
  );
  check(
    "the gateway logs the cap reached, with the app and window",
    gatewayLines().some(
      (l) =>
        l.msg === "safety cap reached" &&
        l.app === CAPPED_APP &&
        l.window === "24h",
    ),
  );
}

async function priceList(j: Omit<Journey, "copies">) {
  step("Price list: draft from the local models.dev, approval, live switch");
  const cli = sh(
    [
      "docker",
      "exec",
      CONTAINERS.admin,
      "bun",
      "apps/admin/src/prices-cli.ts",
      "--commit",
      DEV_CATALOG_COMMIT,
    ],
    { allowFailure: true },
  );
  const cliDraft = /^Draft (\d+), against the active list example-0/m.exec(
    cli.stdout,
  )?.[1];
  check(
    "prices-cli drafts from models.dev at a pinned commit",
    cli.code === 0 && cliDraft !== undefined,
    cli.stdout.slice(0, 300) + cli.stderr.slice(-300),
  );
  const imported = await j.admin.post("/prices/import", {
    commit: "",
    added: "",
  });
  const draftId = must(
    /^\/prices\/drafts\/(\d+)$/.exec(imported.path)?.[1],
    `a draft (${imported.path})`,
  );
  const draft = await j.admin.get(`/prices/drafts/${draftId}`);
  check(
    "the draft compares models.dev with the list in force",
    draft.status === 200 &&
      draft.text.includes("modifié") &&
      draft.text.includes("hors catalogue"),
    draft.text.slice(0, 300),
  );
  const approved = await j.admin.post(`/prices/drafts/${draftId}/approve`);
  const version = must(
    /version=([\w.-]+)/.exec(approved.path)?.[1],
    `an approved version (${approved.path})`,
  );
  check(
    "approved as a version of the day",
    version.startsWith(today()),
    version,
  );
  const activated = gatewayLines().find(
    (l) =>
      l.msg === "price list activated" &&
      l.origin === "internal-api" &&
      l.priceListVersion === version,
  );
  check("the gateway activates it at once", activated !== undefined);
  const active = priceListSchema.parse(
    jsonOf<PriceList>(
      probeOne(
        CONTAINERS.adminFakes,
        internal(j.adminSigner, "GET", INTERNAL_API_PATHS.priceList),
      ),
    ),
  );
  const gemini = active.models.find((m) => m.model === MODELS.gemini);
  const expected = Math.round(
    FAKE_USAGE.gemini.prompt * (gemini?.perMillionTokens?.input ?? 0) +
      (FAKE_USAGE.gemini.candidates + FAKE_USAGE.gemini.thoughts) *
        (gemini?.perMillionTokens?.output ?? 0),
  );
  const refs = { copyRef: newRef("copy"), attemptRef: newRef("try") };
  probeOne(
    CONTAINERS.client,
    aiCall(PATHS.gemini, geminiBody(), j.appKey, refs),
  );
  const line = callLinesOf(refs.attemptRef)[0];
  check(
    "the next call is priced with the new version",
    line?.priceListVersion === version &&
      line.costMicroUsd === expected &&
      expected !== EXAMPLE_COSTS.gemini,
    { line, expected },
  );
  const changed = {
    ...active,
    models: active.models.map((m) =>
      m.model === MODELS.ocr && m.perUnit !== undefined
        ? { ...m, perUnit: { ...m.perUnit, price: m.perUnit.price * 2 } }
        : m,
    ),
  };
  const answers = probe(CONTAINERS.adminFakes, [
    internal(
      j.adminSigner,
      "POST",
      INTERNAL_API_PATHS.priceList,
      JSON.stringify(changed),
    ),
    internal(
      j.adminSigner,
      "POST",
      INTERNAL_API_PATHS.priceList,
      JSON.stringify(active),
    ),
  ]);
  const stale = await j.admin.post(`/prices/drafts/${cliDraft}/approve`);
  check(
    "a draft made before another approval is « périmé »",
    stale.path.includes("error=stale"),
    stale.path,
  );
  check(
    "the same version with other prices: 409, nothing changes",
    answers[0]?.status === 409,
    answers[0]?.body,
  );
  check(
    "the same version, same prices: accepted again",
    answers[1]?.status === 200,
  );
  const checked = await j.admin.post("/prices/check");
  check(
    "« Contrôler maintenant » reads models.dev, the list in force unchanged",
    checked.path.includes("ok=checked"),
    checked.path,
  );

  // The operator's file, its version reused with another price.
  const file = join(j.files.dir, "price-list.json");
  const original = readFileSync(file, "utf8");
  const reused = JSON.parse(original) as PriceList;
  writeFileSync(
    file,
    JSON.stringify({
      ...reused,
      models: reused.models.map((m) =>
        m.model === MODELS.text && m.perMillionTokens !== undefined
          ? {
              ...m,
              perMillionTokens: {
                ...m.perMillionTokens,
                input: (m.perMillionTokens.input ?? 0) * 2,
              },
            }
          : m,
      ),
    }),
  );
  sh(["docker", "restart", CONTAINERS.gateway]);
  const refused = await eventually(
    () => gatewayLines().filter((l) => l.msg === "gateway not started"),
    (lines) => lines.length > 0,
    30_000,
  );
  check(
    "a price file reusing a version with other prices stops the gateway",
    refused.length > 0 && !(await waitHealthy(CONTAINERS.gateway, 5_000)),
    refused[0],
  );
  writeFileSync(file, original);
  sh(["docker", "restart", CONTAINERS.gateway]);
  check(
    "the file put back, the gateway starts again",
    await waitHealthy(CONTAINERS.gateway),
  );
  const restarted = gatewayLines()
    .filter((l) => l.msg === "gateway started")
    .at(-1);
  check(
    "after a restart, the approved version stays in force",
    restarted?.priceListVersion === version,
    restarted,
  );
  return version;
}

async function replays(j: Omit<Journey, "copies">) {
  step("Signed requests: replays refused, across a gateway restart");
  const balance = consumption(
    j.appKey,
    j.appSigner,
    "GET",
    CONSUMPTION_API_PATHS.balance,
  );
  const months = internal(j.adminSigner, "GET", INTERNAL_API_PATHS.usageMonths);
  const [first, replay] = probe(CONTAINERS.client, [balance, balance]);
  check("a signed balance read: 200", first?.status === 200, first?.body);
  check("the same signature again: 401", replay?.status === 401);
  const [internalFirst, internalReplay] = probe(CONTAINERS.adminFakes, [
    months,
    months,
  ]);
  check("a signed internal read: 200", internalFirst?.status === 200);
  check(
    "the same internal signature again: 401",
    internalReplay?.status === 401,
  );
  const fresh = consumption(
    j.appKey,
    j.appSigner,
    "GET",
    CONSUMPTION_API_PATHS.balance,
  );
  probeOne(CONTAINERS.client, fresh);
  sh(["docker", "restart", CONTAINERS.gateway]);
  check(
    "gateway healthy after a restart",
    await waitHealthy(CONTAINERS.gateway),
  );
  const [afterRestart, afterRestartInternal] = [
    probeOne(CONTAINERS.client, fresh),
    probeOne(CONTAINERS.adminFakes, months),
  ];
  check(
    "after the restart, a used consumption signature is still refused",
    afterRestart.status === 401,
  );
  check(
    "after the restart, a used internal signature is still refused",
    afterRestartInternal.status === 401,
  );
  const wrongTag = probeOne(
    CONTAINERS.client,
    signed(
      j.adminSigner,
      "GET",
      `${GATEWAY}${CONSUMPTION_API_PATHS.balance}`,
      undefined,
      { authorization: `Bearer ${j.appKey}` },
    ),
  );
  check(
    "the admin's signature is refused on the consumption API",
    wrongTag.status === 401,
  );
}

async function usageInAdmin(j: Omit<Journey, "copies">, copyRef: string) {
  step("Usage in the admin and the monthly check");
  const page = await j.admin.get(`/usage?ref=${copyRef}`);
  check(
    "« Consommation » finds the copy by its ref",
    page.status === 200 && page.text.includes(copyRef),
  );
  const exported = await j.admin.get(`/usage/export?month=${thisMonth()}`);
  check(
    "the month's export lists the providers and models",
    exported.status === 200 &&
      [MODELS.text, MODELS.gemini, MODELS.ocr].every((m) =>
        exported.text.includes(m),
      ),
  );
  const summary = sh([
    "docker",
    "exec",
    CONTAINERS.gateway,
    "bun",
    "apps/gateway/src/usage-cli.ts",
    "--month",
    thisMonth(),
  ]).stdout;
  check(
    "usage-cli prints the month, calls of unknown usage included",
    summary.includes(MODELS.text) && /unknown/i.test(summary),
  );
}

async function restarts(j: Omit<Journey, "copies">) {
  step("Restarts keep the state");
  const balance = await settledBalance(j);
  const keys = keyCli(["list"]).stdout;
  sh(["docker", "restart", CONTAINERS.admin]);
  check("admin healthy after a restart", await waitHealthy(CONTAINERS.admin));
  // The fakes share the admin's network namespace: they follow it.
  sh(["docker", "restart", CONTAINERS.adminFakes]);
  const signedIn = await j.admin.get("/");
  check(
    "the operator's session survives the admin's restart",
    signedIn.status === 200 && signedIn.path === "/",
    signedIn.path,
  );
  // A call in flight when the gateway is restarted, as during an upgrade.
  const refs = { copyRef: newRef("copy"), attemptRef: newRef("try") };
  const inFlight = probeLater(CONTAINERS.client, [
    aiCall(PATHS.ocr, ocrBody("slow stack-delay:5000"), j.appKey, refs),
  ]);
  await Bun.sleep(1_500);
  sh(["docker", "restart", CONTAINERS.gateway]);
  const [finished] = await inFlight;
  check(
    "a call in flight at a restart ends and is metered before the gateway stops",
    finished?.status === 200 &&
      callLinesOf(refs.attemptRef)[0]?.costMicroUsd === EXAMPLE_COSTS.ocr,
    { status: finished?.status, error: finished?.error },
  );
  check(
    "gateway healthy after a restart",
    await waitHealthy(CONTAINERS.gateway),
  );
  check("app keys kept", keyCli(["list"]).stdout === keys);
  // Kept, less the call in flight that ended: its cost in credits, as its
  // debit rounds it, debited meanwhile or not (ADR 0039).
  const kept = await balanceOf(j);
  const spent =
    (balance.balanceHundredths ?? 0) - (kept.balanceHundredths ?? 0);
  check(
    "the balance the app reads is kept, less the call in flight",
    (kept.version ?? 0) >= (balance.version ?? 0) &&
      spent >= Math.floor(creditsOfCost(EXAMPLE_COSTS.ocr)) &&
      spent <= Math.ceil(creditsOfCost(EXAMPLE_COSTS.ocr)),
    { balance, kept },
  );
  const call = probeOne(
    CONTAINERS.client,
    aiCall(PATHS.ocr, ocrBody(), j.appKey),
  );
  check("calls go on after the restarts", call.status === 200);
}

function auditChain(admin: Admin) {
  return admin.texts("/audit", ".notice");
}

/**
 * A command of the tools image as root, with deploy/ (its backup and restore
 * scripts), the backups' directory and the age recipients, and the volumes
 * given: as the operator runs them on the host.
 */
function backupTools(
  files: Files,
  volumes: string[],
  command: string,
  stdin?: string,
): Run {
  return sh(
    [
      "docker",
      "run",
      "--rm",
      "-i",
      ...volumes.flatMap((v) => ["-v", v]),
      "-v",
      `${join(root, "deploy")}:/deploy:ro`,
      "-v",
      `${files.dir}/backups:/backups`,
      "-v",
      `${files.dir}/backup-recipients.txt:/recipients.txt:ro`,
      IMAGES.tools,
      "bash",
      "-c",
      command,
    ],
    stdin === undefined ? {} : { stdin },
  );
}

/** A copy of one OCR call, reported finished; its ref. */
function reportedCopy(j: Omit<Journey, "copies">): string {
  const copyRef = newRef("copy");
  const attemptRef = newRef("try");
  const [call, report] = probe(CONTAINERS.client, [
    aiCall(PATHS.ocr, ocrBody(), j.appKey, { copyRef, attemptRef }),
    consumption(
      j.appKey,
      j.appSigner,
      "POST",
      CONSUMPTION_API_PATHS.consumptions,
      JSON.stringify({
        copyRef,
        attemptRef,
        finishedAt: new Date().toISOString(),
      }),
      { "idempotency-key": copyRef },
    ),
  ]);
  must(call?.status === 200 && report?.status === 201, "a reported copy");
  return copyRef;
}

/** The app's statement line of a copy, once the admin debited it. */
async function debitedLine(j: Omit<Journey, "copies">, copyRef: string) {
  return eventually(
    () =>
      jsonOf<{
        lines?: { copyRef: string; debitedHundredths: number | null }[];
      }>(
        probeOne(
          CONTAINERS.client,
          consumption(
            j.appKey,
            j.appSigner,
            "GET",
            `${CONSUMPTION_API_PATHS.statement}?month=${thisMonth()}`,
          ),
        ),
      ).lines?.find((l) => l.copyRef === copyRef),
    (line) => line?.debitedHundredths != null,
  );
}

async function gatewayRestoredAlone(j: Omit<Journey, "copies">) {
  step("The gateway alone put back from its backup, as the runbook says");
  const volume = must(
    inspect<{ Name?: string; Destination: string }[]>(
      CONTAINERS.gateway,
      ".Mounts",
    ).find((m) => m.Destination === "/data")?.Name,
    "the gateway's volume",
  );
  const backup = must(
    /^(gateway-\S+\.sqlite\.age)$/m.exec(
      backupTools(
        j.files,
        [`${volume}:/gateway`],
        "GATEWAY_DB=/gateway/gateway.sqlite BACKUP_DIR=/backups AGE_RECIPIENTS_FILE=/recipients.txt BACKUP_KEEP=1 /deploy/backup.sh",
      ).stdout,
    )?.[1],
    "a gateway backup",
  );
  // A copy reported after the backup: debited, then lost with the store.
  const lost = reportedCopy(j);
  check(
    "a copy reported after the backup is debited",
    (await debitedLine(j, lost))?.debitedHundredths != null,
  );
  sh(["docker", "stop", CONTAINERS.gateway]);
  backupTools(
    j.files,
    [`${volume}:/gateway`],
    [
      `AGE_IDENTITY_FILE=- /deploy/restore.sh /backups/${backup} /gateway/gateway.restored.sqlite`,
      "mkdir /gateway/aside",
      "mv /gateway/gateway.sqlite /gateway/gateway.sqlite-wal /gateway/gateway.sqlite-shm /gateway/aside/ 2>/dev/null || true",
      "mv /gateway/gateway.restored.sqlite /gateway/gateway.sqlite",
      "chown 65532:65532 /gateway/gateway.sqlite",
    ].join(" && "),
    j.files.ageIdentity,
  );
  sh(["docker", "start", CONTAINERS.gateway]);
  check(
    "the gateway starts on its restored store",
    await waitHealthy(CONTAINERS.gateway),
  );
  const next = reportedCopy(j);
  const line = await debitedLine(j, next);
  check(
    "a copy reported after the restore is debited, not skipped",
    line?.debitedHundredths != null,
    line,
  );
}

async function backupAndRestore(j: Omit<Journey, "copies">) {
  step("Backup while running, restore into fresh volumes");
  // The calls made last are debited at the next sync (ADR 0039): the
  // ledger is read once a whole sync, 30 seconds, left it as it was.
  const readLedger = () =>
    j.admin.texts(`/clients/${j.clientId}/ledger`, "tbody tr");
  let ledgerBefore = await readLedger();
  for (let tries = 0; tries < 4; tries += 1) {
    await Bun.sleep(35_000);
    const again = await readLedger();
    if (JSON.stringify(again) === JSON.stringify(ledgerBefore)) break;
    ledgerBefore = again;
  }
  const balanceBefore = (await balanceOf(j)).balanceHundredths;
  const usageBefore = sh([
    "docker",
    "exec",
    CONTAINERS.gateway,
    "bun",
    "apps/gateway/src/usage-cli.ts",
    "--month",
    thisMonth(),
  ]).stdout;
  const tools = (volumes: string[], command: string, stdin?: string) =>
    backupTools(j.files, volumes, command, stdin);
  const backup = tools(
    [`${PROJECT}_gateway-data:/gateway`, `${PROJECT}_admin-data:/admin`],
    "GATEWAY_DB=/gateway/gateway.sqlite ADMIN_DB=/admin/admin.sqlite BACKUP_DIR=/backups AGE_RECIPIENTS_FILE=/recipients.txt /deploy/backup.sh",
  ).stdout;
  const gatewayBackup = must(
    /^(gateway-\S+\.sqlite\.age)$/m.exec(backup)?.[1],
    "a gateway backup",
  );
  const adminBackup = must(
    /^(admin-\S+\.sqlite\.age)$/m.exec(backup)?.[1],
    "an admin backup",
  );
  check("backup.sh backs up both stores while they run", true);

  for (const volume of Object.values(RESTORED_VOLUMES)) {
    sh(["docker", "volume", "create", volume]);
  }
  const restored = tools(
    [`${RESTORED_VOLUMES.gateway}:/gateway`],
    `AGE_IDENTITY_FILE=- /deploy/restore.sh /backups/${gatewayBackup} /gateway/gateway.sqlite && chown -R 65532:65532 /gateway`,
    j.files.ageIdentity,
  ).stdout;
  const restoredAdmin = tools(
    [`${RESTORED_VOLUMES.admin}:/admin`],
    `AGE_IDENTITY_FILE=- /deploy/restore.sh /backups/${adminBackup} /admin/admin.sqlite && chown -R 65532:65532 /admin`,
    j.files.ageIdentity,
  ).stdout;
  check(
    "restore.sh checks the gateway backup (keys, usage, reports)",
    // Two from the command line, one from « Clés d'app », one from the
    // client's « Apps » tab; revoked keys stay listed.
    /app keys: 4/.test(restored) && /consumption reports: \d+/.test(restored),
    restored,
  );
  check(
    "restore.sh checks the admin backup (passkeys, audit log, ledger)",
    /passkeys: 1/.test(restoredAdmin) && /clients: 1/.test(restoredAdmin),
    restoredAdmin,
  );

  earlierLogs.push(logsOf(CONTAINERS.gateway), logsOf(CONTAINERS.admin));
  compose(["down"]);
  const override = join(j.files.dir, "compose.restored.yaml");
  writeFileSync(
    override,
    [
      "volumes:",
      "  gateway-data:",
      `    name: ${RESTORED_VOLUMES.gateway}`,
      "    external: true",
      "  admin-data:",
      `    name: ${RESTORED_VOLUMES.admin}`,
      "    external: true",
      "",
    ].join("\n"),
  );
  composeFiles.push(override);
  compose(["up", "-d", "--wait", "--wait-timeout", "120"]);
  check(
    "the stack starts on the restored volumes",
    await waitHealthy(CONTAINERS.gateway),
  );
  const mounted = inspect<{ Name?: string; Destination: string }[]>(
    CONTAINERS.gateway,
    ".Mounts",
  ).find((m) => m.Destination === "/data");
  check(
    "the gateway runs on the restored volume",
    mounted?.Name === RESTORED_VOLUMES.gateway,
    mounted,
  );
  const signedIn = await j.admin.get("/");
  check(
    "the operator's session is back with the admin's store",
    signedIn.path === "/",
  );
  check(
    "the client's ledger is the same",
    JSON.stringify(
      await j.admin.texts(`/clients/${j.clientId}/ledger`, "tbody tr"),
    ) === JSON.stringify(ledgerBefore),
  );
  check(
    "the balance the app reads is the same",
    (
      await eventually(
        () => balanceOf(j),
        (b) => b.balanceHundredths !== undefined,
      )
    ).balanceHundredths === balanceBefore,
  );
  check(
    "the gateway's usage is the same",
    sh([
      "docker",
      "exec",
      CONTAINERS.gateway,
      "bun",
      "apps/gateway/src/usage-cli.ts",
      "--month",
      thisMonth(),
    ]).stdout === usageBefore,
  );
  const call = probeOne(
    CONTAINERS.client,
    aiCall(PATHS.responses, responsesBody(), j.appKey),
  );
  check(
    "the restored gateway takes calls with the same app key",
    call.status === 200,
  );
  const chain = await auditChain(j.admin);
  check(
    "the restored audit log's chain holds",
    chain.some((t) => t.startsWith("Chaîne intacte")),
    chain,
  );
}

/** The services' logs of the containers the restore replaced. */
const earlierLogs: string[] = [];

/**
 * Warnings and errors the journey causes on purpose, by message, or by
 * message and reason.
 */
const EXPECTED_PROBLEMS = new Set([
  "call refused",
  "consumption request refused",
  "internal request refused",
  "usage unknown",
  "provider stream cut",
  "provider unreachable",
  "safety cap reached",
  "gateway not started",
  // The admin's sync while the gateway restarts.
  "ledger sync failed",
  // The admin's check at start, when due, may run before the fake
  // models.dev beside it listens: a connection refused. Or before the
  // gateway's internal port listens: compose starts both at once. A failed
  // check is tried again at the next tick.
  "price check failed (TypeError)",
  "price check failed (GatewayUnavailableError)",
]);

function logReview() {
  step("Logs: no unexpected warning or error");
  const lines = [
    ...earlierLogs,
    logsOf(CONTAINERS.gateway),
    logsOf(CONTAINERS.admin),
  ]
    .join("\n")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const notJson = lines.filter((line) => !line.startsWith("{"));
  check("every log line is a JSON line", notJson.length === 0, notJson);
  const problems = lines
    .filter((line) => line.startsWith("{"))
    .map(
      (line) =>
        JSON.parse(line) as { level?: string; msg?: string; reason?: string },
    )
    .filter((line) => line.level === "warn" || line.level === "error");
  const unexpected = problems.filter(
    (line) =>
      !EXPECTED_PROBLEMS.has(line.msg ?? "") &&
      !EXPECTED_PROBLEMS.has(`${line.msg} (${line.reason})`),
  );
  const seen = [
    ...new Set(
      problems.map((p) => `${p.msg}${p.reason ? ` (${p.reason})` : ""}`),
    ),
  ];
  console.log(`       seen: ${seen.join("; ")}`);
  check("no unexpected warning or error", unexpected.length === 0, unexpected);
}

function noContentKept(files: Files) {
  step("No content kept: logs and stores");
  const logs = [
    ...earlierLogs,
    logsOf(CONTAINERS.gateway),
    logsOf(CONTAINERS.admin),
  ].join("\n");
  check(
    "no prompt or output in the gateway's and the admin's logs",
    !logs.includes(PROMPT_MARKER) && !logs.includes(OUTPUT_MARKER),
  );
  check(
    "no secret in the logs",
    files.secretValues.every((secret) => !logs.includes(secret)),
  );
  const found = sh(
    [
      "docker",
      "run",
      "--rm",
      "-v",
      `${PROJECT}_gateway-data:/stores/gateway:ro`,
      "-v",
      `${PROJECT}_admin-data:/stores/admin:ro`,
      "-v",
      `${RESTORED_VOLUMES.gateway}:/stores/restored-gateway:ro`,
      "-v",
      `${RESTORED_VOLUMES.admin}:/stores/restored-admin:ro`,
      IMAGES.tools,
      "bash",
      "-c",
      `grep -r -a -l -e '${PROMPT_MARKER}' -e '${OUTPUT_MARKER}' /stores | wc -l`,
    ],
    { allowFailure: true },
  ).stdout.trim();
  check("no prompt or output in any store file", found === "0", found);
}

// ---------------------------------------------------------------------------

function tearDown(dir: string | null) {
  step("Tear down");
  compose(["down", "-v", "--remove-orphans"], true);
  // After the restore, `down -v` leaves the first volumes: removed by name.
  for (const volume of [
    ...Object.values(RESTORED_VOLUMES),
    `${PROJECT}_gateway-data`,
    `${PROJECT}_admin-data`,
  ]) {
    sh(["docker", "volume", "rm", "-f", volume], { allowFailure: true });
  }
  sh(["docker", "network", "rm", APP_NETWORK], { allowFailure: true });
  sh(["docker", "image", "rm", ...Object.values(IMAGES)], {
    allowFailure: true,
  });
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  console.log("  stack, volumes, networks, images and files removed");
}

function build() {
  step("Build the images of this checkout");
  for (const [dockerfile, image] of [
    ["apps/gateway/Dockerfile", IMAGES.gateway],
    ["apps/admin/Dockerfile", IMAGES.admin],
    ["deploy/test/tools.Dockerfile", IMAGES.tools],
  ] as const) {
    sh(["docker", "build", "-q", "-f", dockerfile, "-t", image, "."]);
    console.log(`  built ${image}`);
  }
}

async function main() {
  if (process.argv.includes("--down")) {
    tearDown(null);
    // The files of a run kept with STACK_TEST_KEEP=1.
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith("metered-stacktest-")) {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      }
    }
    return;
  }
  const chrome = must(findChrome(), "Chrome or Chromium (set CHROME_PATH)");
  const dir = mkdtempSync(join(tmpdir(), "metered-stacktest-"));
  chmodSync(dir, 0o755);
  let browser: Browser | null = null;
  const { STACK_TEST_KEEP: keepVariable } = process.env;
  const keep = keepVariable === "1";
  try {
    build();
    const files = await writeFiles(dir);
    await bringUp(files);
    hardening(files);

    step("App keys and their limits, from the command line");
    const app = addKey(APP);
    const limits = keyCli([
      "limits",
      String(app.id),
      "--cap-per-day",
      "15",
      "--cap-per-30-days",
      "150",
      "--reserved-cost",
      "0.50",
      "--operations",
      "openai/responses,openai/embeddings,gemini/generateContent,gemini/streamGenerateContent,mistral/ocr,mistral/embeddings",
      "--models",
      [
        `openai/${MODELS.text}`,
        `openai/${MODELS.openaiEmbedding}`,
        `gemini/${MODELS.gemini}`,
        `mistral/${MODELS.ocr}`,
        `mistral/${MODELS.mistralEmbedding}`,
      ].join(","),
    ]);
    check("key:add then key:limits", limits.code === 0);
    const capped = addKey(CAPPED_APP);
    keyCli([
      "limits",
      String(capped.id),
      "--cap-per-day",
      "0.35",
      "--reserved-cost",
      "0.05",
      "--operations",
      "openai/responses",
    ]);
    const keyLines = gatewayLines().filter(
      (l) => l.msg === "app key added" || l.msg === "app key limits set",
    );
    check(
      "each key and limit change is in the gateway's log, never the key",
      keyLines.length === 4 && !logsOf(CONTAINERS.gateway).includes(app.key),
    );

    browser = await launchBrowser(chrome);
    const admin = await operatorSetup(files, browser);
    const appSigning = generateRequestSigningKeys();
    const clientId = await operatorConfiguration(admin, appSigning.publicKey);
    const journey = {
      files,
      admin,
      appKey: app.key,
      appSigner: readRequestSigner(appSigning.privateKey, APP),
      adminSigner: readRequestSigner(files.adminSigningKey),
      clientId,
    };

    const granted = await eventually(
      () => balanceOf(journey),
      (b) => b.balanceHundredths === 100_000,
    );
    check(
      "the app reads its client's 1000 credits",
      granted.balanceHundredths === 100_000,
      granted,
    );

    relayChecks(app.key);
    refusalChecks(app.key, capped.key);
    await providerBehaviourChecks(app.key);
    const debited = await reportsAndDebits(journey);
    await unknownCost(journey);
    await corrections(journey, debited);
    await liveBalanceAlerts(journey);
    safetyCaps(capped.key);
    await priceList(journey);
    await replays(journey);
    await usageInAdmin(journey, debited.copyRef);

    step("Audit log");
    const chain = await auditChain(admin);
    check(
      "the audit log's chain holds",
      chain.some((t) => t.startsWith("Chaîne intacte")),
      chain,
    );

    await restarts(journey);
    await backupAndRestore(journey);
    await gatewayRestoredAlone(journey);
    noContentKept(files);
    logReview();
  } catch (error) {
    check(
      "the journey ran to its end",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    browser?.close();
    if (keep) {
      console.log(
        `\nSTACK_TEST_KEEP=1: the stack runs on; files in ${dir}. Remove it with bun deploy/test/stack-test.ts --down`,
      );
    } else tearDown(dir);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length} passed, ${failed.length} failed`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();

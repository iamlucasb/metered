import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEV_CATALOG_COMMIT,
  DEV_CATALOG_FILES,
} from "../apps/admin/src/testing/dev-catalog";
import { createFakeEcb } from "../apps/admin/src/testing/fake-ecb";
import { createFakeModelsDev } from "../apps/admin/src/testing/fake-models-dev";
import { startFakeSmtp } from "../apps/admin/src/testing/fake-smtp";

// `bun run dev`: a local gateway in front of a fake upstream (OpenAI,
// Vertex AI and Mistral), and the admin in front of the gateway's internal
// API, with a fresh signing key pair, the fictitious seed (usage,
// consumption reports, two clients) and a fake SMTP server that prints the
// subject of each mail. Data stays in `.dev/`
// (ignored by git). Ports: DEV_GATEWAY_PORT (4310), DEV_ADMIN_PORT (4311),
// DEV_INTERNAL_PORT (4312), DEV_UPSTREAM_PORT (4313), DEV_SMTP_PORT (4314),
// DEV_MODELS_DEV_PORT (4315), DEV_ECB_PORT (4317).

const root = new URL("..", import.meta.url).pathname;
const port = (name: string, fallback: number) =>
  String(Number(process.env[name]) || fallback);
const ports = {
  gateway: port("DEV_GATEWAY_PORT", 4310),
  admin: port("DEV_ADMIN_PORT", 4311),
  internal: port("DEV_INTERNAL_PORT", 4312),
  upstream: port("DEV_UPSTREAM_PORT", 4313),
  smtp: port("DEV_SMTP_PORT", 4314),
  modelsDev: port("DEV_MODELS_DEV_PORT", 4315),
  ecb: port("DEV_ECB_PORT", 4317),
};
const gatewayData = join(root, ".dev/gateway");
const adminData = join(root, ".dev/admin");
mkdirSync(gatewayData, { recursive: true });
mkdirSync(adminData, { recursive: true });

function bun(script: string, env: Record<string, string>) {
  return spawnSync("bun", [join(root, script)], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

// A key pair for this run: the admin signs, the gateway checks.
const { ADMIN_SIGNING_KEY = "", ADMIN_PUBLIC_KEY = "" } = Object.fromEntries(
  bun("apps/admin/src/signing-key-cli.ts", {})
    .stdout.split("\n")
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [
      line.slice(0, line.indexOf("=")),
      line.slice(line.indexOf("=") + 1),
    ]),
);

process.stdout.write(
  bun("apps/gateway/src/testing/dev-seed-cli.ts", { DATA_DIR: gatewayData })
    .stdout,
);
process.stdout.write(
  bun("apps/admin/src/testing/dev-seed-cli.ts", { DATA_DIR: adminData }).stdout,
);

// Reminders and balance alerts land here, never in a real mailbox.
const smtp = startFakeSmtp(Number(ports.smtp));
/** A header's MIME encoded words (`=?UTF-8?Q?…?=`, `=?UTF-8?B?…?=`) as text. */
function decodeHeader(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(
      /=\?utf-8\?([BQ])\?([^?]*)\?=/gi,
      (_all, kind: string, text: string) =>
        kind.toUpperCase() === "B"
          ? Buffer.from(text, "base64").toString("utf8")
          : Buffer.from(
              text
                .replace(/_/g, " ")
                .replace(/=([0-9A-F]{2})/gi, (_m, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                ),
              "latin1",
            ).toString("utf8"),
    );
}
smtp.onMail = (mail) => {
  const subject = /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(mail.data)?.[1] ?? "";
  console.log(
    `[smtp] mail to ${mail.to.join(", ")}: ${decodeHeader(subject.replace(/\r\n[ \t]/g, " "))}`,
  );
};

// The price list's imports and daily check read this, never GitHub.
const modelsDev = Bun.serve({
  port: Number(ports.modelsDev),
  hostname: "127.0.0.1",
  fetch: createFakeModelsDev(DEV_CATALOG_FILES, DEV_CATALOG_COMMIT).fetch,
});

// The daily USD rate reads this, never the ECB (ADR 0036).
const ecb = Bun.serve({
  port: Number(ports.ecb),
  hostname: "127.0.0.1",
  fetch: createFakeEcb().fetch,
});

const adminEnv = {
  DATA_DIR: adminData,
  PORT: ports.admin,
  HOST: "127.0.0.1",
  ADMIN_ORIGIN: `http://localhost:${ports.admin}`,
  GATEWAY_INTERNAL_URL: `http://127.0.0.1:${ports.internal}`,
  ADMIN_SIGNING_KEY,
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: ports.smtp,
  SMTP_SECURITY: "none",
  MAIL_FROM: "metered (dev) <billing@operator.example>",
  OPERATOR_EMAIL: "operator@operator.example",
  MODELS_DEV_MIRROR_URL: `http://127.0.0.1:${ports.modelsDev}`,
  ECB_RATES_URL: `http://127.0.0.1:${ports.ecb}/eurofxref-daily.xml`,
};

// A throwaway service account for this run: the fake token endpoint takes
// it, and Vertex AI answers at every location, the `eu` region included.
const devServiceAccount = JSON.stringify({
  type: "service_account",
  project_id: "dev-project",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
  client_email: "gateway@dev-project.iam.gserviceaccount.example",
  token_uri: `http://127.0.0.1:${ports.upstream}/token`,
});

const services = [
  {
    name: "upstream",
    script: "apps/gateway/src/testing/dev-upstream.ts",
    env: { PORT: ports.upstream },
  },
  {
    name: "gateway",
    script: "apps/gateway/src/main.ts",
    env: {
      DATA_DIR: gatewayData,
      PORT: ports.gateway,
      INTERNAL_PORT: ports.internal,
      ADMIN_PUBLIC_KEY,
      PRICE_LIST_PATH: join(
        root,
        "apps/gateway/prices/price-list.example.json",
      ),
      OPENAI_API_KEY: "dev-not-a-real-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${ports.upstream}/openai/v1`,
      MISTRAL_API_KEY: "dev-not-a-real-key",
      MISTRAL_BASE_URL: `http://127.0.0.1:${ports.upstream}/mistral`,
      GOOGLE_SERVICE_ACCOUNT_JSON: devServiceAccount,
      VERTEX_BASE_URL: `http://127.0.0.1:${ports.upstream}/vertex`,
    },
  },
  { name: "admin", script: "apps/admin/src/main.ts", env: adminEnv },
];

const children = services.map((service) => {
  const child = spawn("bun", [join(root, service.script)], {
    env: { ...process.env, ...service.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) console.log(`[${service.name}] ${line}`);
    });
  }
  child.on("exit", (code) => {
    console.log(`[${service.name}] exited (${code})`);
    stop();
  });
  return child;
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  smtp.stop();
  void modelsDev.stop();
  void ecb.stop();
  setTimeout(() => process.exit(0), 500);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Once the admin answers, a setup token if it has no operator yet.
for (let i = 0; i < 50; i += 1) {
  const ready = await fetch(`http://127.0.0.1:${ports.admin}/healthz`)
    .then((response) => response.ok)
    .catch(() => false);
  if (ready) break;
  await Bun.sleep(100);
}
const setup = bun("apps/admin/src/setup-cli.ts", adminEnv);
console.log(
  [
    "",
    `Admin:   http://localhost:${ports.admin}`,
    `Gateway: http://127.0.0.1:${ports.gateway} (fake OpenAI, Gemini and Mistral behind it; /eu/genai/… for the eu region)`,
    setup.status === 0 ? `\n${setup.stdout.trim()}` : "",
    "",
  ].join("\n"),
);

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { openStore } from "../apps/gateway/src/store";
import {
  CONSUMPTION_API_PATHS,
  creditBalanceSchema,
  generateRequestSigningKeys,
  readRequestSigner,
  statementSchema,
} from "../packages/protocol/src/index";

// `bun run dev:report`, with `bun run dev` running: plays a consuming app
// against the local gateway. It gives `sample-app-prod` a new app key and a
// signing key in the development store (the admin does this in production),
// sends two calls for a new copy, reports the copy finished, and reads the
// balance until the admin has debited it, then the month's statement line.
// Fictitious refs; the fake provider answers.

const root = new URL("..", import.meta.url).pathname;
const port = (name: string, fallback: number) =>
  Number(process.env[name]) || fallback;
const gatewayUrl = `http://127.0.0.1:${port("DEV_GATEWAY_PORT", 4310)}`;
const APP = "sample-app-prod";

const store = openStore(join(root, ".dev/gateway/gateway.sqlite"));
const { key } = store.addAppKey(APP);
const signingKeys = generateRequestSigningKeys();
store.addAppSigningKey(APP, signingKeys.publicKey);
store.close();
const signer = readRequestSigner(signingKeys.privateKey, APP);

const copyRef = randomBytes(16).toString("base64url");
const attemptRef = randomBytes(16).toString("base64url");

async function signed(method: "GET" | "POST", path: string, body = "") {
  const url = `${gatewayUrl}${path}`;
  const bytes = new TextEncoder().encode(body);
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(method === "POST" && { "idempotency-key": copyRef }),
      ...signer.sign({ method, url, body: bytes }),
    },
    ...(method === "POST" && { body: bytes }),
  });
  return { status: response.status, json: (await response.json()) as unknown };
}

for (let i = 0; i < 2; i += 1) {
  const call = await fetch(`${gatewayUrl}/openai/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "x-copy-ref": copyRef,
      "x-attempt-ref": attemptRef,
    },
    body: JSON.stringify({ model: "example-openai-text-model", input: "x" }),
  });
  console.log(`call ${i + 1}: ${call.status}`);
  await call.arrayBuffer();
}

const report = JSON.stringify({
  copyRef,
  attemptRef,
  finishedAt: new Date().toISOString(),
});
console.log(
  "report:",
  await signed("POST", CONSUMPTION_API_PATHS.consumptions, report),
);
console.log(
  "replay:",
  await signed("POST", CONSUMPTION_API_PATHS.consumptions, report),
);
console.log(
  "balance:",
  (await signed("GET", CONSUMPTION_API_PATHS.balance)).json,
);

console.log("waiting for the admin's sync (every 30 s)…");
for (let i = 0; i < 45; i += 1) {
  await Bun.sleep(1_000);
  const balance = creditBalanceSchema.safeParse(
    (await signed("GET", CONSUMPTION_API_PATHS.balance)).json,
  );
  if (balance.success && balance.data.pendingReports === 0) {
    console.log("balance:", balance.data);
    break;
  }
}
const month = new Date().toISOString().slice(0, 7);
const statement = statementSchema.parse(
  (await signed("GET", `${CONSUMPTION_API_PATHS.statement}?month=${month}`))
    .json,
);
console.log(
  "statement line:",
  statement.lines.find((line) => line.copyRef === copyRef),
);

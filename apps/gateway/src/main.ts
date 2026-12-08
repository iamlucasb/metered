import { join } from "node:path";
import { createSignedRequestVerifier } from "@iamlucasb/metered-protocol";
import { loadConfig } from "./config";
import { createGateway, gatewayServerOptions, type LogLine } from "./gateway";
import { createGatewayAlertCounter } from "./gateway-alerts";
import { createInternalApi } from "./internal-api";
import { openPriceLists } from "./price-lists";
import { readPriceList } from "./pricing";
import { openStore } from "./store";

// The gateway process: checks its settings and price list, opens the usage
// store and the price lists on the data volume, and serves. Any setup error
// stops it at once.

const log = (line: LogLine) => console.log(JSON.stringify(line));

function setUp() {
  try {
    const config = loadConfig(process.env);
    const fileList = readPriceList(config.priceListPath);
    const storePath = join(config.dataDir, "gateway.sqlite");
    const store = openStore(storePath);
    const { priceLists, file } = openPriceLists(storePath, fileList);
    if (file === "activated") {
      log({
        level: "info",
        msg: "price list activated",
        priceListVersion: fileList.version,
        pricesToConfirm: fileList.models.filter((price) => price.toConfirm)
          .length,
        origin: "file",
      });
    }
    return { config, priceLists, store };
  } catch (error) {
    // Setup errors name variables, never a value or a path.
    log({
      level: "error",
      msg: "gateway not started",
      reason: error instanceof Error ? error.message : "unknown",
    });
    process.exit(1);
  }
}

const { config, priceLists, store } = setUp();
// The alerts the admin mails the operator about, in memory (ADR 0040).
const alerts = createGatewayAlertCounter();
const app = createGateway({
  config,
  store,
  pricer: priceLists.pricer,
  log,
  alerts,
});

const server = Bun.serve({
  ...gatewayServerOptions(config),
  port: config.port,
  fetch: app.fetch,
});

// The admin's API, on a port of its own (ADR 0015). If it cannot start
// (an address that does not resolve, a port taken), the gateway logs it and
// relays anyway: the admin never stops the calls (ADR 0001).
function serveInternalApi() {
  if (config.internalApi === null) return null;
  try {
    return Bun.serve({
      port: config.internalApi.port,
      ...(config.internalApi.host !== null && {
        hostname: config.internalApi.host,
      }),
      fetch: createInternalApi({
        store,
        priceLists,
        alerts,
        // The nonces are kept in the store: a restart does not forget them.
        verifier: createSignedRequestVerifier(
          config.internalApi.adminPublicKeys,
          {
            nonces: {
              claim: (...claim) => store.claimSignatureNonce(...claim),
            },
          },
        ),
        clientStateRules: config.clientStateRules,
        log,
      }).fetch,
    });
  } catch (error) {
    log({
      level: "error",
      msg: "internal API not started",
      reason: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}
const internalServer = serveInternalApi();

log({
  level: "info",
  msg: "gateway started",
  port: server.port ?? null,
  internalPort: internalServer?.port ?? null,
  priceListVersion: priceLists.active().version,
  pricesToConfirm: priceLists.active().models.filter((price) => price.toConfirm)
    .length,
  openai: config.openai !== null,
  gemini: config.vertex !== null,
  mistral: config.mistral !== null,
});

async function shutdown(signal: string) {
  log({ level: "info", msg: "gateway stopping", signal });
  await Promise.all([server.stop(), internalServer?.stop()]);
  priceLists.close();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

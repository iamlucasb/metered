import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readPriceList } from "../pricing";
import { openStore } from "../store";
import { seedDevUsage } from "./dev-seed";

// `bun run dev:seed`: fictitious usage records in a development gateway's
// store (`DATA_DIR`, default `.dev/gateway`), priced with the example price
// list. Does nothing on a store that already holds records.

const { DATA_DIR, PRICE_LIST_PATH } = process.env;
const dataDir = DATA_DIR || ".dev/gateway";
const priceListPath =
  PRICE_LIST_PATH ||
  new URL("../../prices/price-list.example.json", import.meta.url).pathname;

mkdirSync(dataDir, { recursive: true });
const store = openStore(join(dataDir, "gateway.sqlite"));
if (store.usageMonths().length > 0) {
  console.log(`${dataDir}: already seeded, nothing written.`);
} else {
  const written = seedDevUsage(store, readPriceList(priceListPath), Date.now());
  console.log(`${dataDir}: ${written} fictitious usage records written.`);
}
store.close();

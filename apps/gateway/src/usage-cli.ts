import { join } from "node:path";
import { z } from "zod";
import { openStore } from "./store";
import { runUsageSummary } from "./usage-summary";

// `bun run usage:summary --month YYYY-MM`: run next to the gateway, on the
// same data volume (`DATA_DIR`).

const { DATA_DIR } = process.env;
const dataDir = z.string().min(1).safeParse(DATA_DIR);
if (!dataDir.success) {
  console.error("DATA_DIR: required, the gateway's data volume");
  process.exit(1);
}
const store = openStore(join(dataDir.data, "gateway.sqlite"));
const result = runUsageSummary(process.argv.slice(2), store);
store.close();
(result.exitCode === 0 ? console.log : console.error)(result.output);
process.exit(result.exitCode);

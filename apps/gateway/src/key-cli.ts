import { join } from "node:path";
import { z } from "zod";
import { runKeyCommand } from "./key-command";
import { openStore } from "./store";

// `bun run key:add <app>`, `key:list`, `key:revoke <id>`: run next to the
// gateway, on the same data volume (`DATA_DIR`).

const { DATA_DIR } = process.env;
const dataDir = z.string().min(1).safeParse(DATA_DIR);
if (!dataDir.success) {
  console.error("DATA_DIR: required, the gateway's data volume");
  process.exit(1);
}
const store = openStore(join(dataDir.data, "gateway.sqlite"));
const result = runKeyCommand(process.argv.slice(2), store);
store.close();
(result.exitCode === 0 ? console.log : console.error)(result.output);
process.exit(result.exitCode);

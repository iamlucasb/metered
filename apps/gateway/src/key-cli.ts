import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { LogLine } from "./gateway";
import { runKeyCommand } from "./key-command";
import { openStore } from "./store";

// `bun run key:add <app>`, `key:list`, `key:revoke <id>`, `key:limits <id>`:
// run next to the gateway, on the same data volume (`DATA_DIR`).

/**
 * Each key added or revoked, and each change of limits, is logged where the
 * gateway logs: run with
 * `docker exec` in the gateway's container, the line goes to the output of
 * the container's first process, which the log driver keeps. It also goes
 * to stderr, for the operator, away from the key printed on stdout.
 */
function log(line: LogLine): void {
  const text = `${JSON.stringify(line)}\n`;
  process.stderr.write(text);
  if (process.pid === 1) return;
  try {
    appendFileSync("/proc/1/fd/1", text);
  } catch {
    // Not in a container, or not allowed: stderr holds the line.
  }
}

const { DATA_DIR } = process.env;
const dataDir = z.string().min(1).safeParse(DATA_DIR);
if (!dataDir.success) {
  console.error("DATA_DIR: required, the gateway's data volume");
  process.exit(1);
}
const store = openStore(join(dataDir.data, "gateway.sqlite"));
const result = runKeyCommand(process.argv.slice(2), store, log);
store.close();
(result.exitCode === 0 ? console.log : console.error)(result.output);
process.exit(result.exitCode);

import { appNameSchema } from "@metered/protocol";
import type { LogLine } from "./gateway";
import type { Store } from "./store";

const USAGE = [
  "Usage:",
  "  bun run key:add <app>     add a key for an app; the key is shown once",
  "  bun run key:list          list the keys (never the keys themselves)",
  "  bun run key:revoke <id>   revoke a key",
].join("\n");

export type KeyCommandResult = { exitCode: 0 | 1; output: string };

/**
 * The app key command: `add <app>`, `list`, `revoke <id>`. Each key added
 * or revoked is logged with `log`, metadata only, never the key.
 */
export function runKeyCommand(
  args: readonly string[],
  store: Store,
  log: (line: LogLine) => void,
): KeyCommandResult {
  const [command, argument] = args;
  switch (command) {
    case "add": {
      if (
        !appNameSchema.safeParse(argument).success ||
        argument === undefined
      ) {
        return {
          exitCode: 1,
          output: `The app name must be a lowercase slug (a-z, 0-9, -).\n${USAGE}`,
        };
      }
      const { id, key } = store.addAppKey(argument);
      log({
        level: "info",
        msg: "app key added",
        keyId: id,
        app: argument,
        origin: "cli",
      });
      return {
        exitCode: 0,
        output: [
          `Key id ${id} for ${argument}. Copy it now: it is not shown again.`,
          key,
        ].join("\n"),
      };
    }
    case "list": {
      const lines = store
        .listAppKeys()
        .map(
          (key) =>
            `${key.id}\t${key.app}\tcreated ${key.createdAt}\t${
              key.revokedAt === null ? "active" : `revoked ${key.revokedAt}`
            }`,
        );
      return {
        exitCode: 0,
        output: lines.length === 0 ? "No keys." : lines.join("\n"),
      };
    }
    case "revoke": {
      const id = Number(argument);
      if (!Number.isSafeInteger(id) || !store.revokeAppKey(id)) {
        return { exitCode: 1, output: `No active key with id ${argument}.` };
      }
      log({
        level: "info",
        msg: "app key revoked",
        keyId: id,
        app:
          store.listAppKeys().find((listed) => listed.id === id)?.app ?? null,
        origin: "cli",
      });
      return { exitCode: 0, output: `Key id ${id} revoked.` };
    }
    default:
      return { exitCode: 1, output: USAGE };
  }
}

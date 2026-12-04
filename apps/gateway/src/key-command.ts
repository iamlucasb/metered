import {
  type AppKeyLimits,
  appKeyLimitsSchema,
  appNameSchema,
} from "@iamlucasb/metered-protocol";
import type { LogLine } from "./gateway";
import type { Store } from "./store";

const USAGE = [
  "Usage:",
  "  bun run key:add <app>     add a key for an app; the key is shown once",
  "  bun run key:list          list the keys (never the keys themselves)",
  "  bun run key:revoke <id>   revoke a key",
  "  bun run key:limits <id> [options]",
  "                            show a key's limits, or change those given:",
  "    --cap-per-day <USD>          safety cap over the last 24 hours",
  "    --cap-per-30-days <USD>      safety cap over the last 30 days",
  "    --reserved-cost <USD>        counted per call in flight or of unknown cost",
  "    --operations <a,b|all>       such as openai/responses,mistral/ocr",
  "    --models <a,b|all>           such as openai/<model>; all: every priced one",
  "    --unpriced-models <allowed|refused>",
].join("\n");

const MICRO = 1_000_000;

/** A USD amount with at most six decimals, as integer micro-dollars; null if not one. */
function microUsdOf(amount: string): number | null {
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(amount);
  if (match === null) return null;
  const [, units = "0", fraction = ""] = match;
  return Number(units) * MICRO + Number(fraction.padEnd(6, "0"));
}

function usdOf(microUsd: number): string {
  return `${Math.floor(microUsd / MICRO)}.${String(microUsd % MICRO).padStart(6, "0")}`;
}

/** A comma-separated list, or null for `all`. */
function listOf(value: string): string[] | null {
  return value === "all" ? null : value.split(",").map((item) => item.trim());
}

/** The limits with the options applied, or why they cannot be. */
function changedLimits(
  current: AppKeyLimits,
  options: readonly string[],
): { readonly limits: AppKeyLimits } | { readonly problem: string } {
  const changed: Record<keyof AppKeyLimits, unknown> = { ...current };
  for (let index = 0; index < options.length; index += 2) {
    const option = options[index] ?? "";
    const value = options[index + 1];
    if (value === undefined) return { problem: `${option} needs a value.` };
    switch (option) {
      case "--cap-per-day":
      case "--cap-per-30-days":
      case "--reserved-cost": {
        const microUsd = microUsdOf(value);
        if (microUsd === null) {
          return {
            problem: `${option} takes a USD amount with at most six decimals.`,
          };
        }
        const field = (
          {
            "--cap-per-day": "safetyCapPerDayMicroUsd",
            "--cap-per-30-days": "safetyCapPer30DaysMicroUsd",
            "--reserved-cost": "reservedCostPerCallMicroUsd",
          } as const
        )[option];
        changed[field] = microUsd;
        break;
      }
      case "--operations":
        changed.operations = listOf(value);
        break;
      case "--models":
        changed.models = listOf(value);
        break;
      case "--unpriced-models":
        if (value !== "allowed" && value !== "refused") {
          return { problem: "--unpriced-models is allowed or refused." };
        }
        changed.allowUnpricedModels = value === "allowed";
        break;
      default:
        return { problem: `Unknown option ${option}.` };
    }
  }
  const parsed = appKeyLimitsSchema.safeParse(changed);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) =>
      issue.path.length === 0
        ? issue.message
        : `${issue.path.join(".")}: ${issue.message}`,
    );
    return { problem: `Invalid limits:\n- ${problems.join("\n- ")}` };
  }
  return { limits: parsed.data };
}

function describeLimits(id: number, app: string, limits: AppKeyLimits): string {
  return [
    `Key id ${id} (${app}):`,
    `  safety cap, last 24 hours: ${usdOf(limits.safetyCapPerDayMicroUsd)} USD`,
    `  safety cap, last 30 days: ${usdOf(limits.safetyCapPer30DaysMicroUsd)} USD`,
    `  reserved cost per call: ${usdOf(limits.reservedCostPerCallMicroUsd)} USD`,
    `  operations: ${limits.operations?.join(", ") ?? "all"}`,
    `  models: ${limits.models?.join(", ") ?? "every priced model"}`,
    `  unpriced models: ${limits.allowUnpricedModels ? "allowed" : "refused"}`,
  ].join("\n");
}

/**
 * The log line of limits set on a key, from the key command or the
 * internal API: the limits, never a key.
 */
export function appKeyLimitsSetLine(
  keyId: number,
  app: string,
  limits: AppKeyLimits,
  origin: "cli" | "internal-api",
): LogLine {
  return {
    level: "info",
    msg: "app key limits set",
    keyId,
    app,
    origin,
    safetyCapPerDayMicroUsd: limits.safetyCapPerDayMicroUsd,
    safetyCapPer30DaysMicroUsd: limits.safetyCapPer30DaysMicroUsd,
    reservedCostPerCallMicroUsd: limits.reservedCostPerCallMicroUsd,
    operations: limits.operations?.join(",") ?? null,
    models: limits.models?.join(",") ?? null,
    allowUnpricedModels: limits.allowUnpricedModels,
  };
}

export type KeyCommandResult = { exitCode: 0 | 1; output: string };

/**
 * The app key command: `add <app>`, `list`, `revoke <id>`, `limits <id>`.
 * Each key added or revoked, and each change of limits, is logged with
 * `log`, metadata only, never the key.
 */
export function runKeyCommand(
  args: readonly string[],
  store: Store,
  log: (line: LogLine) => void,
): KeyCommandResult {
  const [command, argument, ...options] = args;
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
    case "limits": {
      const id = Number(argument);
      const key = store
        .listAppKeys()
        .find((listed) => listed.id === id && listed.revokedAt === null);
      if (!Number.isSafeInteger(id) || key === undefined) {
        return { exitCode: 1, output: `No active key with id ${argument}.` };
      }
      const current = store.appKeyLimits(id);
      if (options.length === 0) {
        return { exitCode: 0, output: describeLimits(id, key.app, current) };
      }
      const changed = changedLimits(current, options);
      if ("problem" in changed) {
        return { exitCode: 1, output: `${changed.problem}\n${USAGE}` };
      }
      if (!store.setAppKeyLimits(id, changed.limits)) {
        return { exitCode: 1, output: `No active key with id ${argument}.` };
      }
      log(appKeyLimitsSetLine(id, key.app, changed.limits, "cli"));
      return {
        exitCode: 0,
        output: describeLimits(id, key.app, changed.limits),
      };
    }
    default:
      return { exitCode: 1, output: USAGE };
  }
}

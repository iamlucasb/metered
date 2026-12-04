import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_APP_KEY_LIMITS } from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogLine } from "./gateway";
import { runKeyCommand as runWithLog } from "./key-command";
import { openStore, type Store } from "./store";

let dir: string;
let store: Store;
let logs: LogLine[];

function runKeyCommand(args: readonly string[], on: Store) {
  return runWithLog(args, on, (line) => logs.push(line));
}

beforeEach(() => {
  logs = [];
  dir = mkdtempSync(join(tmpdir(), "metered-keys-"));
  store = openStore(join(dir, "gateway.sqlite"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function keyIn(output: string): string {
  const key = output.match(/mtr_[A-Za-z0-9_-]{43}/)?.[0];
  if (key === undefined) throw new Error("no key in the output");
  return key;
}

describe("key add", () => {
  it("shows a new key once, and the gateway knows its app", () => {
    const result = runKeyCommand(["add", "sample-app-preprod"], store);
    expect(result.exitCode).toBe(0);
    expect(store.appOfKey(keyIn(result.output))).toMatchObject({
      app: "sample-app-preprod",
    });
  });

  it("gives each call a different key", () => {
    const first = keyIn(runKeyCommand(["add", "sample-app"], store).output);
    const second = keyIn(runKeyCommand(["add", "sample-app"], store).output);
    expect(first).not.toBe(second);
  });

  it("stores only a hash of the key", () => {
    const key = keyIn(runKeyCommand(["add", "sample-app"], store).output);
    store.close();
    const files = ["gateway.sqlite", "gateway.sqlite-wal"].map((name) => {
      try {
        return readFileSync(join(dir, name)).toString("latin1");
      } catch {
        return "";
      }
    });
    expect(files.join("")).not.toContain(key);
    expect(files.join("")).not.toContain(key.slice(4));
    store = openStore(join(dir, "gateway.sqlite"));
  });

  it("refuses an app name that is not a short slug", () => {
    const result = runKeyCommand(["add", "Some App!"], store);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("app name");
  });

  it("refuses admin, reserved for the admin's signatures", () => {
    const result = runKeyCommand(["add", "admin"], store);
    expect(result.exitCode).toBe(1);
    expect(store.listAppKeys()).toEqual([]);
  });
});

describe("key list", () => {
  it("lists the keys without showing them", () => {
    const key = keyIn(runKeyCommand(["add", "sample-app"], store).output);
    const result = runKeyCommand(["list"], store);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("sample-app");
    expect(result.output).not.toContain(key);
  });
});

describe("key revoke", () => {
  it("revokes a key by its id: the gateway no longer knows it", () => {
    const added = runKeyCommand(["add", "sample-app"], store).output;
    const key = keyIn(added);
    const id = added.match(/id (\d+)/)?.[1] ?? "";
    expect(runKeyCommand(["revoke", id], store).exitCode).toBe(0);
    expect(store.appOfKey(key)).toBeNull();
    expect(runKeyCommand(["list"], store).output).toMatch(/revoked/);
  });

  it("keeps the other keys of the app valid, for a rotation", () => {
    const old = runKeyCommand(["add", "sample-app"], store).output;
    const fresh = keyIn(runKeyCommand(["add", "sample-app"], store).output);
    runKeyCommand(["revoke", old.match(/id (\d+)/)?.[1] ?? ""], store);
    expect(store.appOfKey(fresh)).toMatchObject({ app: "sample-app" });
  });

  it("fails on an unknown id", () => {
    expect(runKeyCommand(["revoke", "999"], store).exitCode).toBe(1);
  });
});

describe("key log", () => {
  it("logs each key added and revoked from the command, without the key", () => {
    const added = runKeyCommand(["add", "sample-app"], store).output;
    const id = Number(added.match(/id (\d+)/)?.[1]);
    runKeyCommand(["revoke", String(id)], store);
    expect(logs).toEqual([
      {
        level: "info",
        msg: "app key added",
        keyId: id,
        app: "sample-app",
        origin: "cli",
      },
      {
        level: "info",
        msg: "app key revoked",
        keyId: id,
        app: "sample-app",
        origin: "cli",
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(keyIn(added));
  });
});

describe("key limits", () => {
  function addedId(): number {
    const added = runKeyCommand(["add", "sample-app"], store).output;
    return Number(added.match(/id (\d+)/)?.[1]);
  }

  it("shows a key's limits, the defaults until it is given its own", () => {
    const id = addedId();
    const result = runKeyCommand(["limits", String(id)], store);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(
      [
        `Key id ${id} (sample-app):`,
        "  safety cap, last 24 hours: 20.000000 USD",
        "  safety cap, last 30 days: 200.000000 USD",
        "  reserved cost per call: 1.000000 USD",
        "  operations: all",
        "  models: every priced model",
        "  unpriced models: refused",
      ].join("\n"),
    );
  });

  it("sets the caps in USD, exactly, and the operations and models a key may use", () => {
    const id = addedId();
    const result = runKeyCommand(
      [
        "limits",
        String(id),
        "--cap-per-day",
        "5.25",
        "--cap-per-30-days",
        "50",
        "--reserved-cost",
        "0.000001",
        "--operations",
        "openai/responses,mistral/ocr",
        "--models",
        "openai/example-model",
        "--unpriced-models",
        "allowed",
      ],
      store,
    );
    expect(result.exitCode).toBe(0);
    expect(store.appKeyLimits(id)).toEqual({
      safetyCapPerDayMicroUsd: 5_250_000,
      safetyCapPer30DaysMicroUsd: 50_000_000,
      reservedCostPerCallMicroUsd: 1,
      operations: ["openai/responses", "mistral/ocr"],
      models: ["openai/example-model"],
      allowUnpricedModels: true,
    });
    expect(result.output).toContain(
      "  operations: openai/responses, mistral/ocr",
    );
  });

  it("changes only what it is given, and goes back to every operation and model with all", () => {
    const id = addedId();
    runKeyCommand(["limits", String(id), "--operations", "mistral/ocr"], store);
    runKeyCommand(["limits", String(id), "--cap-per-day", "3"], store);
    expect(store.appKeyLimits(id)).toMatchObject({
      safetyCapPerDayMicroUsd: 3_000_000,
      operations: ["mistral/ocr"],
    });
    runKeyCommand(["limits", String(id), "--operations", "all"], store);
    expect(store.appKeyLimits(id).operations).toBeNull();
  });

  it.each([
    [["--cap-per-day", "1.0000001"]],
    [["--cap-per-day", "-1"]],
    [["--cap-per-day", "300"]],
    [["--operations", "openai/files"]],
    [["--models", "example-model"]],
    [["--unpriced-models", "maybe"]],
    [["--colour", "blue"]],
    [["--cap-per-day"]],
  ])("refuses %j, changing nothing", (options) => {
    const id = addedId();
    const result = runKeyCommand(["limits", String(id), ...options], store);
    expect(result.exitCode).toBe(1);
    expect(store.appKeyLimits(id)).toEqual(DEFAULT_APP_KEY_LIMITS);
    expect(logs.filter((line) => line.msg === "app key limits set")).toEqual(
      [],
    );
  });

  it("fails on a revoked or unknown key", () => {
    const id = addedId();
    runKeyCommand(["revoke", String(id)], store);
    expect(runKeyCommand(["limits", String(id)], store).exitCode).toBe(1);
    expect(
      runKeyCommand(["limits", "999", "--cap-per-day", "1"], store).exitCode,
    ).toBe(1);
  });

  it("logs the limits it sets, with the key id and the app", () => {
    const id = addedId();
    runKeyCommand(
      ["limits", String(id), "--models", "openai/a-model,openai/b-model"],
      store,
    );
    expect(logs.at(-1)).toEqual({
      level: "info",
      msg: "app key limits set",
      keyId: id,
      app: "sample-app",
      origin: "cli",
      safetyCapPerDayMicroUsd: 20_000_000,
      safetyCapPer30DaysMicroUsd: 200_000_000,
      reservedCostPerCallMicroUsd: 1_000_000,
      operations: null,
      models: "openai/a-model,openai/b-model",
      allowUnpricedModels: false,
    });
  });
});

describe("key command", () => {
  it("prints its usage on an unknown command", () => {
    const result = runKeyCommand(["rotate"], store);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("key:add <app>");
  });
});

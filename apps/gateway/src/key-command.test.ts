import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("key command", () => {
  it("prints its usage on an unknown command", () => {
    const result = runKeyCommand(["rotate"], store);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("key:add <app>");
  });
});

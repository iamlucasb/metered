import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateRequestSigningKeys } from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdminDatabase } from "./admin-database";

// The admin's own processes, on a file in a throwaway folder. Every address
// they are given is a closed port of this machine.

const CLOSED = "http://127.0.0.1:9";
let dataDir: string;
let started: Bun.Subprocess<"ignore", "pipe", "pipe">[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "metered-admin-"));
});
afterEach(async () => {
  // A process a failed test left running.
  for (const process of started) process.kill("SIGKILL");
  await Promise.all(started.map((process) => process.exited));
  started = [];
  rmSync(dataDir, { recursive: true, force: true });
});

function start(script: string) {
  const spawned = Bun.spawn(
    [process.execPath, join(import.meta.dirname, script)],
    {
      env: {
        DATA_DIR: dataDir,
        HOST: "127.0.0.1",
        PORT: String(freePort()),
        ADMIN_ORIGIN: "http://localhost:8090",
        GATEWAY_INTERNAL_URL: CLOSED,
        ADMIN_SIGNING_KEY: generateRequestSigningKeys().privateKey,
        ECB_RATES_URL: CLOSED,
        MODELS_DEV_MIRROR_URL: CLOSED,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  started.push(spawned);
  return spawned;
}

function freePort(): number | undefined {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  return port;
}

/** The first log line about the start, once the admin wrote it. */
async function startLine(admin: ReturnType<typeof start>) {
  let text = "";
  for await (const chunk of admin.stdout) {
    text += new TextDecoder().decode(chunk);
    const line = text
      .split("\n")
      .slice(0, -1)
      .find((l) => /"msg":"admin (not )?started"/.test(l));
    if (line !== undefined) return JSON.parse(line);
  }
  throw new Error(`no start line in: ${text}`);
}

async function startAndStop() {
  const admin = start("main.ts");
  const line = await startLine(admin);
  admin.kill("SIGTERM");
  await admin.exited;
  return line;
}

/** What a later version leaves: a step of a module, unknown to this one. */
function applyLaterStep(module: string, step: number) {
  const db = openAdminDatabase(join(dataDir, "admin.sqlite"));
  db.query(
    "INSERT INTO schema_migrations (module, step, applied_at) VALUES (?, ?, ?)",
  ).run(module, step, "2030-01-15T12:00:00.000Z");
  db.close();
}

// Real processes: slower than a unit test on a busy machine.
describe("the admin's start", { timeout: 30_000 }, () => {
  it("starts on a new file, then on the file it wrote: it knows every step it applied", async () => {
    expect(await startAndStop()).toMatchObject({ msg: "admin started" });
    expect(await startAndStop()).toMatchObject({ msg: "admin started" });
  });

  it.each([
    ["billing", 99],
    ["module-of-a-later-version", 1],
  ])("refuses a file a later version changed: %s %i", async (module, step) => {
    await startAndStop();
    applyLaterStep(module, step);
    const admin = start("main.ts");
    expect(await startLine(admin)).toMatchObject({
      level: "error",
      msg: "admin not started",
      reason: expect.stringContaining(
        `unknown schema steps: ${module} ${step}`,
      ),
    });
    expect(await admin.exited).toBe(1);
    const setup = start("setup-cli.ts");
    expect(await setup.exited).toBe(1);
    expect(await new Response(setup.stderr).text()).toContain(
      "Going back to the previous version",
    );
  });
});

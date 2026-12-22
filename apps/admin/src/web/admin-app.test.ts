import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  type AppKeyListing,
  DEFAULT_APP_KEY_LIMITS,
  generateRequestSigningKeys,
  readRequestSigner,
} from "@iamlucasb/metered-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAcknowledgements } from "../acknowledgements";
import { openAdminDatabase } from "../admin-database";
import { type AuditLog, createAuditLog } from "../audit-log";
import { type Auth, createAuth } from "../auth";
import {
  type ClientStates,
  createClientStates,
} from "../billing/client-states";
import { type Clients, createClients } from "../billing/clients";
import { createEcbSource } from "../billing/ecb";
import {
  createExchangeRateFeed,
  type ExchangeRateFeed,
} from "../billing/exchange-rate-feed";
import { createLedger, type Ledger } from "../billing/ledger";
import { createReminders, type Reminders } from "../billing/reminders";
import { createGatewayClient } from "../gateway-client";
import {
  createOperatorSettings,
  type OperatorSettings,
} from "../operator-settings";
import { createModelsDevSource } from "../prices/models-dev";
import { createPriceBook, type PriceBook } from "../prices/price-book";
import {
  createFakeGateway,
  FAKE_COPY_REF,
  FAKE_PRICE_LIST,
  FAKE_SUMMARY,
  type FakeGateway,
} from "../testing/fake-gateway";
import {
  createFakeModelsDev,
  type FakeModelsDev,
  LIST_OF_RECORDED_MODELS,
  RECORDED_COMMIT,
  recordedCatalogFiles,
} from "../testing/fake-models-dev";
import {
  createSoftAuthenticator,
  type SoftAuthenticator,
} from "../testing/soft-authenticator";
import { type AdminLogLine, createAdminApp } from "./admin-app";

const ORIGIN = "https://admin.example.test";
const MINUTE = 60_000;
const COOKIE = "__Host-metered-session";

let db: Database;
let auditLog: AuditLog;
let auth: Auth;
let gateway: FakeGateway;
let app: ReturnType<typeof createAdminApp>;
let now: number;
let passkey: SoftAuthenticator;
let logs: AdminLogLine[];
let clients: Clients;
let ledger: Ledger;
let reminders: Reminders;
let clientStates: ClientStates;
let syncs: number;
let catalog: FakeModelsDev;
let prices: PriceBook;
let operatorSettings: OperatorSettings;
let exchangeRates: ExchangeRateFeed;
let ecbAnswer: () => Response;
let rateUpdates: number;

/** The recorded ECB file, at another day and dollar rate. */
const ecbFile = (day: string, usdPerEur: string) =>
  readFileSync(
    new URL("../../test/fixtures/ecb/eurofxref-daily.xml", import.meta.url),
    "utf8",
  )
    .replace("2026-12-04", day)
    .replace("rate='1.0801'", `rate='${usdPerEur}'`);

beforeEach(() => {
  logs = [];
  db = openAdminDatabase(":memory:");
  now = Date.UTC(2030, 0, 15, 8, 0, 0);
  auditLog = createAuditLog(db, () => now);
  auth = createAuth({ db, origin: ORIGIN, auditLog, now: () => now });
  const keys = generateRequestSigningKeys();
  gateway = createFakeGateway(keys.publicKey);
  syncs = 0;
  clients = createClients({ db, auditLog, now: () => now });
  reminders = createReminders({
    db,
    auditLog,
    clients,
    mailer: null,
    log: () => {},
    now: () => now,
  });
  ledger = createLedger({
    db,
    auditLog,
    clients,
    now: () => now,
  });
  const gatewayClient = createGatewayClient({
    baseUrl: "http://gateway.example:8081",
    signer: readRequestSigner(keys.privateKey),
    fetch: gateway.fetch,
  });
  clientStates = createClientStates({
    db,
    clients,
    ledger,
    gateway: gatewayClient,
    auditLog,
    now: () => now,
  });
  catalog = createFakeModelsDev(recordedCatalogFiles());
  prices = createPriceBook({
    db,
    auditLog,
    gateway: gatewayClient,
    catalog: createModelsDevSource({ fetch: catalog.fetch }),
    mailer: null,
    now: () => now,
  });
  operatorSettings = createOperatorSettings({ db, auditLog, now: () => now });
  // 1 EUR = 1.25 USD: 1 USD = 0.80 EUR.
  ecbAnswer = () => new Response(ecbFile("2030-01-14", "1.25"));
  rateUpdates = 0;
  exchangeRates = createExchangeRateFeed({
    db,
    clients,
    auditLog,
    source: createEcbSource({ fetch: async () => ecbAnswer(), now: () => now }),
    maxChangePercent: 10,
    staleAfterDays: 3,
    now: () => now,
  });
  app = createAdminApp({
    auth,
    operatorSettings,
    auditLog,
    prices,
    acknowledgements: createAcknowledgements({ db, auditLog, now: () => now }),
    billing: {
      clients,
      ledger,
      reminders,
      clientStates,
      exchangeRates,
      updateExchangeRateSoon: () => {
        rateUpdates += 1;
      },
      thresholdFloorHundredths: -5_000,
      syncSoon: () => {
        syncs += 1;
      },
    },
    gateway: gatewayClient,
    origin: ORIGIN,
    now: () => now,
    authRequestsPerMinute: 10,
    log: (line) => logs.push(line),
  });
  passkey = createSoftAuthenticator({ origin: ORIGIN });
});

afterEach(() => db.close());

/** A browser on the admin's origin: keeps the session cookie. */
class Browser {
  cookie: string | null = null;
  csrf: string | null = null;

  async request(
    path: string,
    init: {
      method?: string;
      json?: unknown;
      form?: Record<string, string | readonly string[]>;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = init.method ?? ((init.json ?? init.form) ? "POST" : "GET");
    const headers = new Headers(init.headers);
    if (this.cookie !== null) headers.set("cookie", `${COOKIE}=${this.cookie}`);
    if (method !== "GET" && init.origin !== null) {
      headers.set("origin", init.origin ?? ORIGIN);
    }
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      if (this.csrf !== null) headers.set("x-csrf-token", this.csrf);
      body = JSON.stringify(init.json);
    } else if (init.form !== undefined) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(
        Object.entries(init.form).flatMap(
          ([name, value]): [string, string][] =>
            typeof value === "string"
              ? [[name, value]]
              : value.map((one) => [name, one]),
        ),
      ).toString();
    }
    const response = await app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(body !== undefined && { body }),
      }),
    );
    const setCookie = response.headers.get("set-cookie");
    const value = setCookie?.match(new RegExp(`${COOKIE}=([^;]*)`))?.[1];
    if (value !== undefined) this.cookie = value === "" ? null : value;
    return response;
  }

  async page(path: string): Promise<string> {
    const response = await this.request(path);
    const text = await response.text();
    this.csrf = text.match(/name="csrf-token" content="([^"]+)"/)?.[1] ?? null;
    return text;
  }

  form(path: string, fields: Record<string, string | readonly string[]> = {}) {
    return this.request(path, {
      form: { csrf: this.csrf ?? "", ...fields },
    });
  }
}

/** The stylesheet and the script a page links, by their paths. */
function assetsOf(page: string): { css: string; js: string } {
  return {
    css: page.match(/<link rel="stylesheet" href="([^"]+)"/)?.[1] ?? "",
    js: page.match(/<script src="([^"]+)"/)?.[1] ?? "",
  };
}

const staticFile = (name: string) =>
  readFileSync(new URL(`./static/${name}`, import.meta.url));

async function setUp(browser: Browser): Promise<string[]> {
  const token = auth.issueSetupToken();
  const start = (await (
    await browser.request("/setup/options", { json: { setupToken: token } })
  ).json()) as { ceremonyId: string; options: never };
  const done = await browser.request("/setup/verify", {
    json: {
      ceremonyId: start.ceremonyId,
      response: passkey.register(start.options),
      passkeyName: "Laptop",
    },
  });
  expect(done.status).toBe(200);
  const { recoveryCodes } = (await done.json()) as { recoveryCodes: string[] };
  await browser.page("/");
  return recoveryCodes;
}

async function signedInBrowser(): Promise<Browser> {
  const browser = new Browser();
  await setUp(browser);
  return browser;
}

describe("admin: security of every response", () => {
  it("sends a strict CSP and the usual hardening headers", async () => {
    const response = await new Browser().request("/sign-in");
    expect(response.headers.get("content-security-policy")).toMatch(
      /^default-src 'none'; script-src 'self' 'sha256-[A-Za-z0-9+/]{43}='; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/,
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("strict-transport-security")).toContain(
      "max-age=",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("allows one inline script, the theme's, by its hash, and no inline style", async () => {
    const browser = await signedInBrowser();
    for (const path of ["/sign-in", "/", "/usage", "/clients", "/keys"]) {
      const response =
        path === "/sign-in"
          ? await new Browser().request(path)
          : await browser.request(path);
      const page = await response.text();
      // Two script elements: the theme line, inline, and admin.js.
      const scripts = page.toLowerCase().split("<script").slice(1);
      expect(scripts).toHaveLength(2);
      expect(scripts[1]).toMatch(
        /^ src="\/static\/admin\.[0-9a-f]{16}\.js" defer=""><\/script>/,
      );
      const theme = scripts[0] ?? "";
      expect(theme.startsWith(">")).toBe(true);
      const hash = createHash("sha256")
        .update(
          page.slice(page.indexOf("<script>") + 8).split("</script>")[0] ?? "",
        )
        .digest("base64");
      expect(response.headers.get("content-security-policy")).toContain(
        `'sha256-${hash}'`,
      );
      expect(page).not.toMatch(/\sstyle=/);
      expect(page).not.toContain("<style");
    }
  });

  it("folds the sidebar into a menu on a phone: a button opens it", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/");
    expect(page).toMatch(
      /<button type="button" class="menu-toggle" aria-expanded="false" aria-controls="side-menu" data-menu-toggle="true">Menu<\/button>/,
    );
    expect(page).toContain('<div class="side-menu" id="side-menu">');
    const css = await (await browser.request(assetsOf(page).css)).text();
    expect(css).toMatch(/@media \(max-width: 720px\)/);
  });

  it("sends the session cookie HttpOnly, Secure, SameSite=Strict, host-only", async () => {
    const browser = new Browser();
    const token = auth.issueSetupToken();
    const start = (await (
      await browser.request("/setup/options", { json: { setupToken: token } })
    ).json()) as { ceremonyId: string; options: never };
    const done = await browser.request("/setup/verify", {
      json: {
        ceremonyId: start.ceremonyId,
        response: passkey.register(start.options),
      },
    });
    const cookie = done.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-metered-session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
  });

  it("refuses a change sent from another origin, or without one", async () => {
    const browser = await signedInBrowser();
    const other = await browser.request("/keys", {
      form: { csrf: browser.csrf ?? "", app: "sample-app" },
      origin: "https://elsewhere.example",
    });
    expect(other.status).toBe(403);
    const none = await browser.request("/keys", {
      form: { csrf: browser.csrf ?? "", app: "sample-app" },
      origin: null,
    });
    expect(none.status).toBe(403);
    expect(gateway.keys).toHaveLength(1);
  });

  it("accepts a form posted by the admin's page with `Origin: null`, as browsers send it", async () => {
    const browser = await signedInBrowser();
    const posted = (fetchSite: string) =>
      app.fetch(
        new Request(`${ORIGIN}/keys/1/revoke`, {
          method: "POST",
          headers: {
            cookie: `${COOKIE}=${browser.cookie}`,
            origin: "null",
            "sec-fetch-site": fetchSite,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ csrf: browser.csrf ?? "" }).toString(),
        }),
      );
    expect((await posted("cross-site")).status).toBe(403);
    expect((await posted("same-origin")).status).toBe(303);
  });

  it("refuses a change without the session's CSRF token", async () => {
    const browser = await signedInBrowser();
    const response = await browser.request("/keys", {
      form: { csrf: "not-the-token", app: "sample-app" },
    });
    expect(response.status).toBe(403);
    expect(gateway.keys).toHaveLength(1);
  });

  it("needs a session and its CSRF token on every change but setting up and signing in", async () => {
    const browser = await signedInBrowser();
    const changes = [
      ...new Set(
        app.routes
          .filter((route) => route.method === "POST")
          .map((route) =>
            route.path.replaceAll(/:[A-Za-z]+/g, "1").replaceAll("*", "x"),
          )
          .filter(
            (path) =>
              !path.startsWith("/setup/") && !path.startsWith("/sign-in/"),
          ),
      ),
    ];
    expect(changes).toContain("/client-states/restart");
    for (const path of changes) {
      const signedOut = await new Browser().request(path, {
        form: { csrf: browser.csrf ?? "" },
      });
      expect([path, signedOut.status]).toEqual([path, 303]);
      expect(signedOut.headers.get("location")).toBe("/sign-in");
      const withoutToken = await browser.request(path, {
        form: { csrf: "not-the-token" },
      });
      expect([path, withoutToken.status]).toEqual([path, 403]);
    }
    const json = await new Browser().request("/client-states/restart", {
      json: {},
    });
    expect(json.status).toBe(401);
    expect(gateway.keys).toHaveLength(1);
  });

  it("masks the CSRF token anew in every page, never shows it as the session holds it, and accepts each mask", async () => {
    const browser = await signedInBrowser();
    const held = auth.session(browser.cookie ?? "")?.csrfToken ?? "";
    expect(held).not.toBe("");
    const masks: string[] = [];
    for (const path of ["/", "/usage", "/"]) {
      const page = await browser.page(path);
      expect(page).not.toContain(held);
      // One mask per page: its forms post what its meta tag holds.
      expect(page).toContain(`name="csrf" value="${browser.csrf}"`);
      masks.push(browser.csrf ?? "");
    }
    expect(new Set(masks).size).toBe(3);
    for (const csrf of masks) {
      const accepted = await browser.request("/attention/acknowledge", {
        form: { csrf },
      });
      expect(accepted.status).toBe(303);
    }
    const [first = ""] = masks;
    const altered = `${first.slice(0, -2)}${first.endsWith("AA") ? "BB" : "AA"}`;
    for (const csrf of [held, altered, `${first}A`, ""]) {
      const refused = await browser.request("/attention/acknowledge", {
        form: { csrf },
      });
      expect(refused.status).toBe(403);
    }
  });

  it("limits the sign-in requests per minute, and logs it once", async () => {
    await signedInBrowser();
    const browser = new Browser();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push(
        (await browser.request("/sign-in/options", { json: {} })).status,
      );
    }
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
    expect(
      auditLog
        .entries()
        .filter((entry) => entry.action === "auth.rate_limited"),
    ).toHaveLength(1);
    now += MINUTE;
    expect(
      (await browser.request("/sign-in/options", { json: {} })).status,
    ).toBe(200);
  });
});

describe("admin: pages over a slow network", () => {
  it("links its stylesheet and script under versioned names, kept for a year by the browser", async () => {
    const page = await new Browser().page("/setup");
    const assets = assetsOf(page);
    expect(assets.css).toMatch(/^\/static\/admin\.[0-9a-f]{16}\.css$/);
    expect(assets.js).toMatch(/^\/static\/admin\.[0-9a-f]{16}\.js$/);
    for (const [path, file, type] of [
      [assets.css, "admin.css", "text/css; charset=utf-8"],
      [assets.js, "admin.js", "text/javascript; charset=utf-8"],
    ] as const) {
      const response = await new Browser().request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(response.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(
        staticFile(file),
      );
    }
    // Every page links the same versions.
    const browser = await signedInBrowser();
    expect(assetsOf(await browser.page("/usage"))).toEqual(assets);
  });

  it("answers the browser's icon request at once, with no page, and lets it keep the answer a day", async () => {
    const browser = await signedInBrowser();
    const icon = await browser.request("/favicon.ico");
    expect(icon.status).toBe(404);
    expect(icon.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(icon.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(icon.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(await icon.text()).toBe("");
  });

  it("serves no asset under another name than its current version", async () => {
    for (const path of [
      "/static/admin.css",
      "/static/admin.js",
      "/static/admin.0123456789abcdef.css",
      "/static/other.0123456789abcdef.js",
    ]) {
      expect((await new Browser().request(path)).status).toBe(404);
    }
  });

  it("fails its health check when its database cannot be read, and logs it", async () => {
    const browser = new Browser();
    expect((await browser.request("/healthz")).status).toBe(200);
    db.close();
    expect((await browser.request("/healthz")).status).toBe(500);
    expect(logs).toEqual([
      { level: "error", msg: "request failed", reason: expect.any(String) },
    ]);
  });

  it("compresses assets and pages with brotli or gzip, as the browser accepts, never a tiny answer", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/");
    const { css } = assetsOf(page);
    for (const path of [css, "/"]) {
      const plain = Buffer.from(
        await (await browser.request(path)).arrayBuffer(),
      );
      const brotli = await browser.request(path, {
        headers: { "accept-encoding": "gzip, deflate, br, zstd" },
      });
      expect(brotli.headers.get("content-encoding")).toBe("br");
      expect(brotli.headers.get("vary")).toContain("accept-encoding");
      expect(brotli.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      const brotliBody = Buffer.from(await brotli.arrayBuffer());
      expect(brotliBody.length).toBeLessThan(plain.length / 3);
      const unpacked = brotliDecompressSync(brotliBody).toString();
      // A page masks its CSRF token anew each time: the rest is the same.
      const unmasked = (text: string) =>
        text.replace(
          /(name="csrf(?:-token)?" (?:content|value)=")[^"]+/g,
          "$1",
        );
      expect(unmasked(unpacked)).toBe(unmasked(plain.toString()));
      for (const accepted of ["gzip", "br;q=0, gzip;q=0.8"]) {
        const gzip = await browser.request(path, {
          headers: { "accept-encoding": accepted },
        });
        expect(gzip.headers.get("content-encoding")).toBe("gzip");
        expect(unmasked(gunzipSync(await gzip.arrayBuffer()).toString())).toBe(
          unmasked(plain.toString()),
        );
      }
      const identity = await browser.request(path, {
        headers: { "accept-encoding": "identity" },
      });
      expect(identity.headers.get("content-encoding")).toBeNull();
      const head = await browser.request(path, {
        method: "HEAD",
        headers: { "accept-encoding": "br" },
      });
      expect(head.headers.get("content-encoding")).toBe("br");
    }
    const health = await browser.request("/healthz", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(health.headers.get("content-encoding")).toBeNull();
    expect(await health.text()).toBe("ok");
  });
});

describe("admin: limits", () => {
  it("counts the sign-in requests per private network user when the network names one", async () => {
    await signedInBrowser();
    const browser = new Browser();
    const asUser = (login: string) =>
      browser.request("/sign-in/options", {
        json: {},
        headers: { "tailscale-user-login": login },
      });
    for (let i = 0; i < 10; i += 1) await asUser("someone@example.test");
    expect((await asUser("someone@example.test")).status).toBe(429);
    expect((await asUser("operator@example.test")).status).toBe(200);
  });

  it("refuses a request body over 64 KiB with 413", async () => {
    const response = await new Browser().request("/sign-in/recovery-code", {
      form: { code: "x".repeat(64 * 1024 + 1) },
    });
    expect(response.status).toBe(413);
  });
});

describe("admin: signing in", () => {
  it("sends a first visit to the setup page, then to the sign-in page", async () => {
    const response = await new Browser().request("/");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/setup");
    await signedInBrowser();
    expect((await new Browser().request("/")).headers.get("location")).toBe(
      "/sign-in",
    );
    expect(
      (await new Browser().request("/setup")).headers.get("location"),
    ).toBe("/sign-in");
  });

  it("shows the recovery codes only once the passkey is enrolled, and says where the setup token comes from", async () => {
    const page = await new Browser().page("/setup");
    expect(page).toMatch(/<section data-role="recovery-codes" hidden=""/);
    expect(page).toContain("runbook");
    expect(page).toContain("bun run dev");
    expect(page).not.toContain("docker exec");
    const css = await (await new Browser().request(assetsOf(page).css)).text();
    // Whatever display a class gives it, an element the page hides stays hidden.
    expect(css).toMatch(
      /\[hidden\]\s*\{(\s*\/\*[^*]*\*\/)?\s*display:\s*none\s*!important;?\s*\}/,
    );
  });

  it("keeps a « ? » and its help inside their paragraph: no block element in a <p>", async () => {
    const page = await new Browser().page("/setup");
    const paragraph = page.slice(
      page.indexOf("<p>Collez le jeton"),
      page.indexOf("</p>", page.indexOf("<p>Collez le jeton")),
    );
    // A <div> would close the <p> in the browser and leave an empty one.
    expect(paragraph).toContain('class="help-button"');
    expect(paragraph).toMatch(/<span id="help-setup-token" popover="auto"/);
    expect(paragraph).not.toMatch(/<(div|section|ul|ol|table|form)\b/);
  });

  it("refuses a wrong setup token with the same answer as any refusal", async () => {
    auth.issueSetupToken();
    const response = await new Browser().request("/setup/options", {
      json: { setupToken: "wrong" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "refused" });
  });

  it("signs in with the passkey and rotates the session token", async () => {
    const browser = await signedInBrowser();
    const before = browser.cookie;
    const start = (await (
      await browser.request("/sign-in/options", { json: {} })
    ).json()) as { ceremonyId: string; options: never };
    const done = await browser.request("/sign-in/verify", {
      json: {
        ceremonyId: start.ceremonyId,
        response: passkey.authenticate(start.options),
      },
    });
    expect(await done.json()).toEqual({ redirect: "/" });
    expect(browser.cookie).not.toBe(before);
    expect(auth.session(before ?? undefined)).toBeNull();
  });

  it("signs in with a recovery code, then sends to the security page", async () => {
    const codes = await setUp(new Browser());
    const browser = new Browser();
    const response = await browser.request("/sign-in/recovery-code", {
      form: { code: codes[0] ?? "" },
    });
    expect(response.headers.get("location")).toBe("/security?recovered=1");
    expect(await browser.page("/security?recovered=1")).toContain(
      "ajoutez une passkey, retirez la perdue",
    );
  });

  it("signs out, and says so", async () => {
    const browser = await signedInBrowser();
    const response = await browser.form("/sign-out");
    expect(response.headers.get("location")).toBe("/sign-in?signed-out=1");
    expect(browser.cookie).toBeNull();
    expect(await browser.page("/sign-in?signed-out=1")).toContain(
      "Vous êtes déconnecté.",
    );
  });

  it("never says a passkey was checked when a recovery code signed in", async () => {
    const codes = await setUp(new Browser());
    const browser = new Browser();
    await browser.request("/sign-in/recovery-code", {
      form: { code: codes[0] ?? "" },
    });
    const page = await browser.page("/security?recovered=1");
    expect(page).not.toContain("passkey vérifiée");
    expect(page).not.toContain("dernière vérification par passkey");
    expect(page).toContain("code de secours");
  });

  it("ends the session after 12 hours", async () => {
    const browser = await signedInBrowser();
    now += 12 * 60 * MINUTE;
    expect((await browser.request("/")).headers.get("location")).toBe(
      "/sign-in",
    );
  });
});

describe("admin: overview and usage", () => {
  it("shows this month's cost per provider, with calls without price, of unknown usage and failed", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain("Vue d&#39;ensemble");
    expect(page).toContain("12,5957"); // total cost, USD
    expect(page).toContain("OpenAI");
    expect(page).toContain("12,3457");
    expect(page).toContain("Gemini (Vertex AI)");
  });

  it("puts « À traiter » first, then three figures: provider cost, debited, margin", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page.indexOf("<h2>À traiter</h2>")).toBeGreaterThan(0);
    expect(page.indexOf("<h2>À traiter</h2>")).toBeLessThan(
      page.indexOf('class="kpis'),
    );
    const labels = [...page.matchAll(/<p class="kpi-label">([^<]*)<\/p>/g)].map(
      (match) => match[1],
    );
    expect(labels).toEqual(["Coût fournisseurs", "Débité (€)", "Marge"]);
    expect(page).not.toContain("Facturé");
  });

  it("lists failed calls, calls without price and of unknown usage in « À traiter », only when there are some", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain("3 appels en échec");
    expect(page).toContain("3 appels sans prix");
    expect(page).toContain("2 appels à usage inconnu");
    gateway.monthUsageRows = gateway.monthUsageRows.map((row) => ({
      ...row,
      failedCalls: 0,
      callsWithoutPrice: 0,
      callsWithUnknownUsage: 0,
    }));
    const quiet = await browser.page("/?month=2030-01");
    expect(quiet).not.toContain("en échec</a>");
    expect(quiet).not.toContain("sans prix</a>");
    expect(quiet).not.toContain("usage inconnu</a>");
  });

  it("lets the operator mark failed calls as seen, until more fail", async () => {
    const browser = await signedInBrowser();
    await browser.page("/?month=2030-01");
    await browser.form("/attention/acknowledge", {
      topic: "failed:2030-01",
      calls: "3",
    });
    expect(await browser.page("/?month=2030-01")).not.toContain(
      "3 appels en échec",
    );
    const [first, ...others] = gateway.monthUsageRows;
    if (first === undefined) throw new Error("no usage row");
    gateway.monthUsageRows = [
      { ...first, calls: first.calls + 1, failedCalls: first.failedCalls + 1 },
      ...others,
    ];
    expect(await browser.page("/?month=2030-01")).toContain(
      "4 appels en échec",
    );
  });

  it("charts six months of credits debited, provider cost and margin, with their table", async () => {
    clients.setExchangeRate(800_000);
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain('role="img" aria-labelledby="margin-trend-title');
    expect(page).toContain(
      '<title id="margin-trend-title">Débité, coût fournisseurs et marge, par mois</title>',
    );
    for (const month of ["août 2029", "décembre 2029", "janvier 2030"]) {
      expect(page).toContain(`<td>${month}</td>`);
    }
    // January: 12.595678 USD at 0.80 = 10.08 EUR of cost, nothing billed.
    expect(page).toContain("-10,08\u00a0€");
  });

  it("lists what needs a look on the overview", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain("Aucun taux USD → EUR");
    expect(page).toContain("3 appels sans prix");
    expect(page).toContain("1 prix à confirmer");
  });

  it("says in « À traiter » when the ECB rate is not updated for days, or refused", async () => {
    await exchangeRates.updateIfDue();
    ecbAnswer = () => new Response("", { status: 503 });
    now += 3 * 24 * 60 * MINUTE - MINUTE;
    await exchangeRates.updateIfDue();
    const browser = await signedInBrowser();
    let page = await browser.page("/?month=2030-01");
    expect(page).not.toContain("non mis à jour");
    now += MINUTE;
    await exchangeRates.updateIfDue();
    page = await browser.page("/?month=2030-01");
    expect(page).toContain("Taux USD → EUR non mis à jour depuis 3 jours");
    expect(page).toContain("BCE illisible (status 503)");
    // 1 EUR = 2 USD: 0.50 EUR a dollar, 37.5 % under 0.80.
    ecbAnswer = () => new Response(ecbFile("2030-01-17", "2"));
    now += 60 * MINUTE;
    await exchangeRates.updateIfDue();
    page = await browser.page("/?month=2030-01");
    expect(page).toContain("Taux BCE refusé");
    expect(page).toContain(
      "1 USD = 0,50 € le 17/01/2030, écart de plus de 10 % avec 0,80 €",
    );
  });

  it("lists an app that calls the gateway without a client, until it is attached to one", async () => {
    const browser = await signedInBrowser();
    expect(await browser.page("/?month=2030-01")).toContain(
      "sample-app-prod : app sans client",
    );
    clients.create({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    clients.attachApp(1, "sample-app-prod");
    expect(await browser.page("/?month=2030-01")).not.toContain(
      "sample-app-prod : app sans client",
    );
  });

  it("sends calls without a price to the price list, model by model, until the model has one", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toMatch(
      /<a href="\/prices\/own\?provider=gemini&amp;model=example-gemini-unpriced-model">gemini\/example-gemini-unpriced-model : 3 appels sans prix<\/a>/,
    );
    const priced = structuredClone(FAKE_PRICE_LIST);
    priced.version = "example-2030-02";
    priced.models.push({
      provider: "gemini",
      model: "example-gemini-unpriced-model",
      toConfirm: false,
      source: "https://provider.example/pricing",
      checkedOn: "2030-01-10",
      perMillionTokens: { input: 1, output: 2 },
    });
    gateway.priceLists.push(priced);
    expect(await browser.page("/?month=2030-01")).not.toContain(
      "appels sans prix",
    );
  });

  it("lets the operator mark calls of unknown usage or without a price as seen, until more come", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain("2 appels à usage inconnu");
    const seen = await browser.form("/attention/acknowledge", {
      topic: "unknown-usage:2030-01",
      calls: "2",
    });
    expect(seen.headers.get("location")).toBe("/?month=2030-01");
    await browser.form("/attention/acknowledge", {
      topic: "no-price:gemini/example-gemini-unpriced-model:2030-01",
      calls: "3",
    });
    const after = await browser.page("/?month=2030-01");
    expect(after).not.toContain("2 appels à usage inconnu");
    expect(after).not.toContain("sans prix</a>");
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "attention.acknowledged",
      details: {
        topic: "no-price:gemini/example-gemini-unpriced-model:2030-01",
        calls: 3,
      },
    });
    gateway.monthUsageRows = gateway.monthUsageRows.map((row) =>
      row.callsWithUnknownUsage > 0
        ? { ...row, calls: row.calls + 1, callsWithUnknownUsage: 3 }
        : row,
    );
    expect(await browser.page("/?month=2030-01")).toContain(
      "3 appels à usage inconnu",
    );
  });

  it("lists the gateway's reports in conflict with the ledger on the overview", async () => {
    const browser = await signedInBrowser();
    const held = {
      id: 1,
      app: "sample-app-preprod",
      copyRef: FAKE_COPY_REF,
      attemptRef: "attempt-ref-000000002",
      finishedAt: "2030-01-15T08:00:00.000Z",
      reportedAt: "2030-01-15T08:00:01.000Z",
      costMicroUsd: 1_250_000,
      calls: 3,
      callsWithUnknownCost: 0,
    };
    ledger.recordReports([held]);
    ledger.recordReports([{ ...held, copyRef: "copy-ref-restored-000001" }]);
    const page = await browser.page("/?month=2030-01");
    expect(page).toContain("1 rapport de la passerelle en conflit");
  });

  it("shows the usage by app, by provider and model, by month, and the copies", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/usage?month=2030-01");
    expect(page).toContain(
      "Aucun contenu n&#39;est conservé, rien que les métadonnées.",
    );
    expect(page).toContain("sample-app-preprod");
    expect(page).toContain("sample-app-prod");
    expect(page).toContain("example-gemini-unpriced-model");
    expect(page).toContain("décembre 2029");
    expect(page).toContain(FAKE_COPY_REF);
  });

  it("charts the month's cost per day, every day of the month, and counts the calls to watch", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/usage?month=2030-01");
    expect(page).toContain(
      'aria-labelledby="cost-per-day-title cost-per-day-desc"',
    );
    // The day of 2030-01-03 in the table: 8.595678 USD.
    expect(page).toContain('<td>03/01/2030</td><td class="num">8,5957</td>');
    expect(page).toContain("<td>31/01/2030</td>");
    // Counters, not a chart: failed, without price, of unknown usage.
    expect(page).not.toContain("calls-to-watch");
    expect(page).toMatch(/En échec<\/p><p class="kpi-value num warn">3</);
    expect(page).toMatch(/Sans prix<\/p><p class="kpi-value num warn">3</);
    expect(page).toMatch(/Usage inconnu<\/p><p class="kpi-value num warn">2</);
  });

  it("finds a copy by part of its ref", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/usage?month=2030-01&ref=6d4a1e9");
    expect(page).toContain(FAKE_COPY_REF);
    expect(page).not.toContain("<code>internal</code></td>");
  });

  it("refuses a ref search with characters no ref holds", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page(
      `/usage?ref=${encodeURIComponent("<script>")}`,
    );
    expect(page).toContain("Référence : A-Z, a-z, 0-9, _ et - seulement.");
    expect(page).toContain('value="&lt;script&gt;"');
    expect(page).not.toContain('value="<script>"');
  });

  it("exports the month exactly as `usage:summary` prints it, and logs the export", async () => {
    const browser = await signedInBrowser();
    const response = await browser.request("/usage/export?month=2030-01");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="usage-2030-01.tsv"',
    );
    expect(await response.text()).toBe(FAKE_SUMMARY);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "usage.exported",
      details: { month: "2030-01" },
    });
  });

  it("says when the gateway cannot be read, and logs why", async () => {
    const browser = await signedInBrowser();
    gateway.failWith = 502;
    const response = await browser.request("/");
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Passerelle injoignable");
    expect(logs).toEqual([
      { level: "error", msg: "gateway unavailable", reason: "status 502" },
    ]);
  });
});

describe("admin: app keys", () => {
  it("lists the keys", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/keys");
    expect(page).toContain("sample-app-preprod");
    expect(page).toContain("Révoquer");
  });

  it("creates a key after a recent passkey check, shows it once, and logs it without the key", async () => {
    const browser = await signedInBrowser();
    const response = await browser.form("/keys", { app: "sample-app-prod" });
    // Post, redirect, get: the key never in the URL, shown once.
    expect(response.headers.get("location")).toBe("/keys?created=1");
    const shown = await browser.request("/keys?created=1");
    expect(shown.headers.get("cache-control")).toBe("no-store");
    const page = await shown.text();
    const key = page.match(/mtr_[A-Za-z0-9_-]+/)?.[0];
    expect(key).toBeDefined();
    expect(page).toContain("elle ne sera plus affichée");
    expect(await browser.page("/keys?created=1")).not.toContain(key);
    expect(gateway.keys).toHaveLength(2);
    const entry = auditLog.entries({ limit: 1 })[0];
    expect(entry).toMatchObject({
      action: "app_key.created",
      details: { keyId: 2, app: "sample-app-prod" },
    });
    expect(JSON.stringify(auditLog.entries())).not.toContain(key);
    expect(await browser.page("/keys")).not.toContain(key);
  });

  it("asks for a passkey check before creating a key when the last one is older than 15 minutes", async () => {
    const browser = await signedInBrowser();
    now += 16 * MINUTE;
    await browser.page("/keys");
    const response = await browser.form("/keys", { app: "sample-app-prod" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/reauth?next=%2Fkeys");
    expect(gateway.keys).toHaveLength(1);
  });

  it.each([
    ["//3232235777"],
    ["//intranet-host/keys"],
    ["//admin.example.test/keys"],
    ["/\\example.test"],
    ["https://example.test/"],
    ["/keys?x=1"],
  ])(
    "sends back only to a page of the admin after a passkey check, not to %s",
    async (next) => {
      const browser = await signedInBrowser();
      const page = await browser.page(
        `/reauth?next=${encodeURIComponent(next)}`,
      );
      expect(page).toContain('data-next="/"');
    },
  );

  it("sends back to the page asked for after a passkey check", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/reauth?next=%2Fkeys");
    expect(page).toContain('data-next="/keys"');
  });

  it("creates the key once the passkey check is renewed", async () => {
    const browser = await signedInBrowser();
    now += 16 * MINUTE;
    await browser.page("/keys");
    const start = (await (
      await browser.request("/reauth/options", { json: {} })
    ).json()) as { ceremonyId: string; options: never };
    const renewed = await browser.request("/reauth/verify", {
      json: {
        ceremonyId: start.ceremonyId,
        response: passkey.authenticate(start.options),
      },
    });
    expect(renewed.status).toBe(200);
    const response = await browser.form("/keys", { app: "sample-app-prod" });
    expect(response.status).toBe(303);
    expect(gateway.keys).toHaveLength(2);
  });

  it("refuses an app name that is not a short slug", async () => {
    const browser = await signedInBrowser();
    const response = await browser.form("/keys", { app: "Some App!" });
    expect(response.status).toBe(400);
    expect(gateway.keys).toHaveLength(1);
  });

  it("revokes a key and logs it", async () => {
    const browser = await signedInBrowser();
    const response = await browser.form("/keys/1/revoke");
    expect(response.headers.get("location")).toBe("/keys?revoked=1");
    expect(gateway.keys[0]?.revokedAt).not.toBeNull();
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "app_key.revoked",
      details: { keyId: 1 },
    });
  });
});

describe("admin: app key limits", () => {
  const limitsForm = {
    safetyCapPerDay: "5",
    safetyCapPer30Days: "50",
    reservedCostPerCall: "0,25",
    operationsMode: "listed",
    operation: ["mistral/ocr", "openai/responses"],
    models: "mistral/example-ocr-model\nopenai/example-model-a\n",
    allowUnpricedModels: "yes",
  };

  it("shows each active key's limits and what it spent against its caps", async () => {
    const browser = await signedInBrowser();
    gateway.keys[0] = {
      ...(gateway.keys[0] as AppKeyListing),
      spend: { lastDayMicroUsd: 2_500_000, last30DaysMicroUsd: 12_000_000 },
    };
    const page = await browser.page("/keys");
    expect(page).toContain("2,5 USD sur 20 USD");
    expect(page).toContain("12 USD sur 200 USD");
    expect(page).toContain("toutes les opérations");
    expect(page).toContain("tous les modèles de la grille");
    expect(page).toContain('href="/keys/1/limits"');
  });

  it("sets a key's limits after a recent passkey check, on the gateway, journaled", async () => {
    const browser = await signedInBrowser();
    const form = await browser.page("/keys/1/limits");
    expect(form).toContain("Limites de la clé n° 1");
    now += 16 * MINUTE;
    await browser.page("/keys/1/limits");
    expect(
      (await browser.form("/keys/1/limits", limitsForm)).headers.get(
        "location",
      ),
    ).toBe("/reauth?next=%2Fkeys%2F1%2Flimits");
    now -= 16 * MINUTE;
    await browser.page("/keys/1/limits");
    const saved = await browser.form("/keys/1/limits", limitsForm);
    expect(saved.headers.get("location")).toBe("/keys?limits-set=1");
    expect(gateway.keys[0]?.limits).toEqual({
      safetyCapPerDayMicroUsd: 5_000_000,
      safetyCapPer30DaysMicroUsd: 50_000_000,
      reservedCostPerCallMicroUsd: 250_000,
      operations: ["openai/responses", "mistral/ocr"],
      models: ["mistral/example-ocr-model", "openai/example-model-a"],
      allowUnpricedModels: true,
    });
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "app_key.limits_set",
      details: {
        keyId: 1,
        app: "sample-app-preprod",
        safetyCapPerDayMicroUsd: 5_000_000,
        operations: "openai/responses, mistral/ocr",
      },
    });
    expect(await browser.page("/keys?limits-set=1")).toContain(
      "Limites de la clé n° 1 appliquées.",
    );
  });

  it("refuses limits that do not hold together, and keeps what was typed", async () => {
    const browser = await signedInBrowser();
    await browser.page("/keys/1/limits");
    const refused = await browser.form("/keys/1/limits", {
      ...limitsForm,
      safetyCapPerDay: "80",
      models: "not a model",
    });
    expect(refused.status).toBe(400);
    const page = await refused.text();
    expect(page).toContain("not a model");
    expect(page).toContain('value="80"');
    expect(gateway.keys[0]?.limits).toEqual(DEFAULT_APP_KEY_LIMITS);
  });

  it("lists a key at its safety cap on the overview: its calls are refused", async () => {
    const browser = await signedInBrowser();
    gateway.keys[0] = {
      ...(gateway.keys[0] as AppKeyListing),
      spend: { lastDayMicroUsd: 19_500_000, last30DaysMicroUsd: 19_500_000 },
    };
    const page = await browser.page("/");
    expect(page).toContain("sample-app-preprod : plafond de 24 h atteint");
    expect(page).toContain('href="/keys/1/limits"');
  });
});

describe("admin: price list, audit log, security", () => {
  it("says in words from which input size a tier's prices apply", async () => {
    const browser = await signedInBrowser();
    const tiered = structuredClone(FAKE_PRICE_LIST);
    tiered.version = "example-2030-02";
    const [first] = tiered.models;
    if (first !== undefined) {
      tiered.models[0] = {
        ...first,
        tiers: [
          {
            aboveInputTokens: 200_000,
            perMillionTokens: { input: 2, output: 12 },
          },
        ],
      };
    }
    gateway.priceLists.push(tiered);
    expect(await browser.page("/prices")).toContain(
      "au-delà de 200\u202f000 tokens d&#39;entrée : entrée 2, sortie 12",
    );
  });

  it("shows the price list: version, entries, source, check date, prices to confirm", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/prices");
    expect(page).toContain("example-2030-01");
    expect(page).toContain("example-openai-text-model");
    expect(page).toContain('href="https://provider.example/ocr-pricing"');
    expect(page).toContain("02/01/2030");
    expect(page).toContain("à confirmer");
    expect(page).toContain("0,001");
  });

  it("shows the audit log and that its chain holds", async () => {
    const browser = await signedInBrowser();
    await browser.form("/keys/1/revoke");
    const page = await browser.page("/audit");
    expect(page).toContain("Chaîne intacte");
    expect(page).toContain("Clé d&#39;app révoquée");
    expect(page).toContain("Mise en service");
  });

  it("writes each entry's details in French, amounts formatted, the full hash at hand", async () => {
    const browser = await signedInBrowser();
    clients.create({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    ledger.recordInvoice(1, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amountCents: 5_000,
      creditsHundredths: 10_000,
    });
    ledger.adjust(1, {
      hundredths: -250,
      note: "Duplicate copy",
      idempotencyKey: "form-0001",
    });
    const page = await browser.page("/audit");
    expect(page).toContain("client : <strong>Atelier Exemple</strong>");
    expect(page).toContain("crédits : <strong>-2,50</strong>");
    expect(page).toContain("montant : <strong>50,00\u00a0€</strong>");
    expect(page).toContain("multiple : <strong>×\u00a02,5</strong>");
    expect(page).toContain("prix du crédit : <strong>0,50\u00a0€</strong>");
    for (const raw of ["hundredths", "clientId", "amountCents", "MicroEur"]) {
      expect(page).not.toContain(raw);
    }
    const head = auditLog.head();
    expect(page).toContain(`data-copy="${head?.hash}"`);
  });

  it("says when the audit chain is broken", async () => {
    const browser = await signedInBrowser();
    db.run("DROP TRIGGER audit_log_append_only_update");
    db.run("UPDATE audit_log SET actor = 'console' WHERE seq = 2");
    expect(await browser.page("/audit")).toContain(
      "Chaîne rompue à l&#39;entrée n° 2",
    );
  });

  it("lists the passkeys, used at setup, and the recovery codes left", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/security");
    expect(page).toContain("Laptop");
    expect(page).not.toContain("jamais");
    expect(page).toContain("10 codes inutilisés");
  });

  it("gives new recovery codes after a recent check", async () => {
    const browser = await signedInBrowser();
    const page = await (await browser.form("/security/recovery-codes")).text();
    expect(
      page.match(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/g),
    ).toHaveLength(10);
  });
});

describe("admin: price list from models.dev", () => {
  const OWN_PRICE = {
    provider: "mistral",
    model: "mistral-ocr-4-1",
    "price.page": "0,005",
    aboveInputTokens: "",
    source: "https://provider.example/mistral-pricing",
    checkedOn: "2030-01-14",
    note: "Read on the official page.",
  };

  beforeEach(() => {
    gateway.priceLists.push(LIST_OF_RECORDED_MODELS);
  });

  it("shows the version active on the gateway, its prices to confirm highlighted, and how to update it", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/prices");
    expect(page).toContain("operator-7");
    expect(page).toContain("La passerelle facture avec cette grille.");
    expect(page).toMatch(
      /<tr class="to-confirm">\s*<td[^>]*>[\s\S]*?mistral-ocr-4-1/,
    );
    expect(page).toContain("Fixer ce prix moi-même");
    expect(page).toMatch(
      /<form method="post" action="\/prices\/import"[^>]*>[\s\S]*?Mettre à jour depuis models\.dev<\/button>/,
    );
    expect(page).toContain('<a href="/prices/advanced">Avancé</a>');
  });

  it("keeps drafts, own prices and the check under « Avancé », the list in force alone on the price list", async () => {
    const browser = await signedInBrowser();
    const content = (page: string) =>
      page.split('<main class="content">')[1] ?? "";
    const simple = content(await browser.page("/prices"));
    for (const title of ["Brouillons", "Vos prix", "Contrôle models.dev"]) {
      expect(simple, title).not.toContain(`<h2>${title}</h2>`);
    }
    expect(simple).toContain("<h2>Grille en service</h2>");
    const advanced = content(await browser.page("/prices/advanced"));
    for (const title of ["Brouillons", "Vos prix", "Contrôle models.dev"]) {
      expect(advanced, title).toContain(`<h2>${title}</h2>`);
    }
    expect(advanced).toContain("Importer un brouillon");
    expect(advanced).not.toContain("<h2>Grille en service</h2>");
  });

  it("updates from models.dev's latest commit in one click: a draft to approve", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    const response = await browser.form("/prices/import");
    expect(response.headers.get("location")).toBe("/prices/drafts/1");
    expect(prices.draft(1)?.commit).toBe(RECORDED_COMMIT);
    expect(await browser.page("/prices")).toContain(
      '<a href="/prices/drafts/1">brouillon n° 1</a> à approuver',
    );
  });

  it("imports a draft from the latest commit, and shows its differences field by field", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    const response = await browser.form("/prices/import", {
      commit: "",
      added: "mistral/mistral-embed@eu",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/prices/drafts/1");
    const page = await browser.page("/prices/drafts/1");
    expect(page).toContain(RECORDED_COMMIT.slice(0, 12));
    expect(page).toContain("gemini-3.8-flash");
    expect(page).toContain("modifié");
    expect(page).toContain("mistral-embed");
    expect(page).toContain("nouveau");
    expect(page).toContain("absent du catalogue");
    expect(page).toContain("Approuver");
    expect(gateway.priceLists.at(-1)).toEqual(LIST_OF_RECORDED_MODELS);
  });

  it("refuses a commit that is not a full hash", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    const response = await browser.form("/prices/import", {
      commit: "fabb3f5",
      added: "",
      from: "advanced",
    });
    expect(response.headers.get("location")).toBe(
      "/prices/advanced?error=commit",
    );
    expect(prices.drafts()).toEqual([]);
  });

  it("says when models.dev cannot be read, and drafts nothing", async () => {
    catalog.failWith = 403;
    const browser = await signedInBrowser();
    await browser.page("/prices");
    const response = await browser.form("/prices/import", {
      commit: "",
      added: "",
    });
    expect(response.headers.get("location")).toBe("/prices?error=catalog");
    expect(await browser.page("/prices?error=catalog")).toContain(
      "models.dev illisible : aucun brouillon créé.",
    );
  });

  it("approves a draft after a recent passkey check: a new version on the gateway, journaled", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    await browser.form("/prices/import", {
      commit: RECORDED_COMMIT,
      added: "",
    });
    await browser.page("/prices/drafts/1");
    const response = await browser.form("/prices/drafts/1/approve");
    expect(response.headers.get("location")).toBe(
      "/prices?ok=approved&version=2030-01-15.1",
    );
    expect(gateway.priceLists.at(-1)?.version).toBe("2030-01-15.1");
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "price_list.approved",
      details: { draftId: 1, version: "2030-01-15.1" },
    });
    expect(
      await browser.page("/prices?ok=approved&version=2030-01-15.1"),
    ).toContain("2030-01-15.1");
  });

  it("asks for a passkey check before approving when the last one is older than 15 minutes", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    await browser.form("/prices/import", {
      commit: RECORDED_COMMIT,
      added: "",
    });
    now += 16 * MINUTE;
    await browser.page("/prices/drafts/1");
    const response = await browser.form("/prices/drafts/1/approve");
    expect(response.headers.get("location")).toBe(
      "/reauth?next=%2Fprices%2Fdrafts%2F1",
    );
    expect(gateway.priceLists.at(-1)).toEqual(LIST_OF_RECORDED_MODELS);
  });

  it("discards a draft, journaled", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    await browser.form("/prices/import", {
      commit: RECORDED_COMMIT,
      added: "",
    });
    await browser.page("/prices/drafts/1");
    await browser.form("/prices/drafts/1/discard");
    expect(prices.draft(1)?.status).toBe("discarded");
    expect(auditLog.entries({ limit: 1 })[0]?.action).toBe(
      "price_list.draft_discarded",
    );
  });

  it("lets the operator fix a price himself, kept over every import", async () => {
    const browser = await signedInBrowser();
    const form = await browser.page(
      "/prices/own?provider=mistral&model=mistral-ocr-4-1",
    );
    expect(form).toContain('value="mistral-ocr-4-1"');
    const response = await browser.form("/prices/own", OWN_PRICE);
    expect(response.headers.get("location")).toBe(
      "/prices/advanced?ok=own-price",
    );
    expect(prices.ownPrices()).toMatchObject([
      { model: "mistral-ocr-4-1", field: "page", microUsd: 5_000 },
    ]);
    const page = await browser.page("/prices/advanced");
    expect(page).toContain("Read on the official page.");
    await browser.form("/prices/import", {
      commit: RECORDED_COMMIT,
      added: "",
    });
    expect(await browser.page("/prices/drafts/1")).toContain("votre prix");
  });

  it("fixes a tier's price from the input size it starts above", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices/own");
    await browser.form("/prices/own", {
      ...OWN_PRICE,
      "price.page": "",
      provider: "openai",
      model: "gpt-6-luna",
      aboveInputTokens: "272000",
      "tier.input": "0.2",
    });
    expect(prices.ownPrices()).toMatchObject([
      { field: "tiers.272000.input", microUsd: 200_000 },
    ]);
  });

  it("fixes several prices of a model at once", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices/own");
    const response = await browser.form("/prices/own", {
      ...OWN_PRICE,
      "price.page": "",
      provider: "openai",
      model: "gpt-6-luna",
      "price.input": "1,25",
      "price.cachedInput": "",
      "price.output": "10",
    });
    expect(response.headers.get("location")).toBe(
      "/prices/advanced?ok=own-price",
    );
    expect(
      prices.ownPrices().map(({ field, microUsd }) => [field, microUsd]),
    ).toEqual([
      ["input", 1_250_000],
      ["output", 10_000_000],
    ]);
  });

  it("says an open draft lacks the prices fixed since, and imports it again with them", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    await browser.form("/prices/import", {
      commit: RECORDED_COMMIT,
      added: "",
    });
    await browser.page("/prices/own");
    await browser.form("/prices/own", OWN_PRICE);
    const notice = await browser.page("/prices/advanced?ok=own-price");
    expect(notice).toContain("Absent du brouillon n° 1 : réimportez-le.");
    expect(notice).toContain('action="/prices/drafts/1/reimport"');
    expect(await browser.page("/prices/drafts/1")).toContain(
      "Sans vos derniers prix : approuvé tel quel",
    );
    const again = await browser.form("/prices/drafts/1/reimport");
    expect(again.headers.get("location")).toBe("/prices/drafts/2");
    expect(prices.draft(1)?.status).toBe("discarded");
    const draft = prices.draft(2);
    expect(draft?.commit).toBe(RECORDED_COMMIT);
    expect(draft !== null && prices.lacksOwnPrices(draft)).toBe(false);
  });

  it("refuses an own price that is not one, and keeps nothing", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices/own");
    const response = await browser.form("/prices/own", {
      ...OWN_PRICE,
      source: "http://provider.example/pricing",
    });
    expect(response.status).toBe(400);
    expect(prices.ownPrices()).toEqual([]);
  });

  it("removes an own price", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices/own");
    await browser.form("/prices/own", OWN_PRICE);
    await browser.page("/prices");
    const [own] = prices.ownPrices();
    await browser.form(`/prices/own/${own?.id}/remove`);
    expect(prices.ownPrices()).toEqual([]);
  });

  it("drafts the operator's own prices alone, without models.dev", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices/own");
    await browser.form("/prices/own", OWN_PRICE);
    await browser.page("/prices");
    const response = await browser.form("/prices/drafts");
    expect(response.headers.get("location")).toBe("/prices/drafts/1");
    expect(prices.draft(1)?.commit).toBeNull();
  });

  it("checks the active list against models.dev now, and the overview lists what to look at", async () => {
    const browser = await signedInBrowser();
    await browser.page("/prices");
    const response = await browser.form("/prices/check");
    expect(response.headers.get("location")).toBe(
      "/prices/advanced?ok=checked",
    );
    const page = await browser.page("/prices/advanced");
    expect(page).toContain("Contrôle models.dev");
    expect(page).toContain("gemini-3.8-flash");
    // The daily check surfaces in « À traiter » alone.
    expect(await browser.page("/prices")).not.toContain("Écarts le");
    const overview = await browser.page("/");
    expect(overview).toMatch(
      /<a href="\/prices\/advanced#check">\d+ prix diffèrent de models\.dev/,
    );
  });

  it("lists a check it could not make among what to look at, and changes nothing", async () => {
    catalog.failWith = 403;
    const browser = await signedInBrowser();
    await browser.page("/prices");
    await browser.form("/prices/check");
    const overview = await browser.page("/");
    expect(overview).toContain("Contrôle de la grille impossible");
    expect(gateway.priceLists.at(-1)).toEqual(LIST_OF_RECORDED_MODELS);
  });
});

/** The thresholds of the « Nouveau client » form, no tariff. */
const newClientThresholds = {
  lowBalanceThreshold: "10",
  blockingThreshold: "0",
  creditPrice: "",
  costMultiple: "",
};

/** The settings form of a client, all fields. */
const settingsForm = {
  name: "Atelier Exemple",
  billingEmail: "billing@client.example",
  notes: "Fictitious client",
  lowBalanceThreshold: "10",
  blockingThreshold: "-5",
  creditPrice: "0,5",
  costMultiple: "2,5",
  active: "yes",
};

/**
 * Everything a client needs but its balance: a rate, a tariff, an app with
 * an app key and a signing key on the gateway.
 */
function readyClient(clientId: number) {
  clients.setExchangeRate(800_000);
  clients.setPrice(clientId, {
    costMultipleThousandths: 2_500,
    creditPriceMicroEur: 500_000,
  });
  clients.attachApp(clientId, "sample-app-preprod");
  gateway.signingKeys.push({
    id: gateway.signingKeys.length + 1,
    app: "sample-app-preprod",
    publicKey: generateRequestSigningKeys().publicKey,
    createdAt: "2030-01-01T09:00:00.000Z",
    revokedAt: null,
  });
}

describe("admin: clients", () => {
  async function withClient(browser: Browser): Promise<string> {
    await browser.page("/clients");
    const created = await browser.form("/clients", {
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      ...newClientThresholds,
    });
    expect(created.status).toBe(303);
    const location = created.headers.get("location") ?? "";
    expect(location).toBe("/clients/1?ok=client-created");
    await browser.page("/clients/1");
    return "/clients/1";
  }

  it("says no screen-wide reminder, environment variable or version: the passkey prompt asks when it happens", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.attachApp(1, "sample-app-preprod");
    for (const path of [
      "/",
      "/usage",
      "/clients",
      base,
      `${base}/apps`,
      `${base}/settings`,
      `${base}/billing`,
      "/keys",
      "/settings",
      "/prices",
      "/security",
      "/audit",
    ]) {
      const page = await browser.page(path);
      expect(page, path).not.toContain("vérification par passkey");
      expect(page, path).not.toMatch(/\b[A-Z]+_[A-Z_]+\b/);
      expect(page, path).not.toMatch(/\bADR\b/);
      expect(page, path).not.toMatch(/\(version \d+\)/);
    }
    expect(await browser.page("/reauth?next=/settings")).toContain(
      "vérification par passkey de moins de 15",
    );
  });

  it("creates a client after a recent passkey check, and logs it", async () => {
    const browser = await signedInBrowser();
    await withClient(browser);
    expect(clients.get(1)).toMatchObject({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      lowBalanceThresholdHundredths: 1_000,
      blockingThresholdHundredths: 0,
      active: true,
    });
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "client.created",
    });
    const refused = await browser.form("/clients", {
      name: "Autre Exemple",
      billingEmail: "not a mail",
      ...newClientThresholds,
    });
    expect(refused.headers.get("location")).toBe(
      "/clients?error=invalid-client",
    );
    expect(clients.list()).toHaveLength(1);
  });

  it("prefills a new client's tariff and thresholds, and never makes one without an alert before the block", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/clients");
    const dialog = page.slice(page.indexOf('id="new-client"'));
    // Fictitious defaults, editable; the latest client's once there is one.
    expect(dialog).toContain('name="creditPrice" required');
    expect(dialog).toMatch(/name="lowBalanceThreshold"[^>]*value="100,00"/);
    expect(dialog).toMatch(/name="blockingThreshold"[^>]*value="0,00"/);
    const refused = await browser.form("/clients", {
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      ...newClientThresholds,
      lowBalanceThreshold: "0",
    });
    expect(refused.headers.get("location")).toBe(
      "/clients?error=alert-not-above-block",
    );
    expect(clients.list()).toEqual([]);
    const created = await browser.form("/clients", {
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      lowBalanceThreshold: "20",
      blockingThreshold: "-5",
      creditPrice: "0,5",
      costMultiple: "2,5",
    });
    expect(created.headers.get("location")).toBe(
      "/clients/1?ok=client-created",
    );
    expect(clients.get(1)).toMatchObject({
      lowBalanceThresholdHundredths: 2_000,
      blockingThresholdHundredths: -500,
    });
    expect(clients.prices(1)).toMatchObject([
      { costMultipleThousandths: 2_500, creditPriceMicroEur: 500_000 },
    ]);
    expect(auditLog.entries({ limit: 2 }).map((e) => e.action)).toEqual([
      "client.price_set",
      "client.created",
    ]);
    const next = await browser.page("/clients");
    const nextDialog = next.slice(next.indexOf('id="new-client"'));
    expect(nextDialog).toMatch(/name="creditPrice"[^>]*value="0,50"/);
    expect(nextDialog).toMatch(/name="costMultiple"[^>]*value="2,5"/);
    expect(nextDialog).toMatch(/name="lowBalanceThreshold"[^>]*value="20,00"/);
  });

  it("works a copy's price through in « Paramètres »: its cost, credits and euros", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    expect(await browser.page(`${base}/settings`)).toContain(
      "Fixez tarif et taux pour voir un exemple.",
    );
    clients.setExchangeRate(800_000);
    await browser.form(`${base}/settings`, settingsForm);
    // 0,10 USD × 0,80 = 0,08 € × 2,5 = 0,20 € ÷ 0,50 € = 0,40 crédit.
    expect(await browser.page(`${base}/settings`)).toContain(
      "Exemple : 0,10 USD (0,08\u00a0€) → 0,40 crédit → 0,20\u00a0€.",
    );
  });

  it("asks for a passkey check before any change when the last one is older than 15 minutes", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    now += 16 * MINUTE;
    await browser.page(base);
    const response = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    expect(response.headers.get("location")).toBe(
      "/reauth?next=%2Fclients%2F1%2Fbilling",
    );
    expect(ledger.balance(1)).toBe(0);
  });

  it("lists the clients with their balance and whether they are active, not ready or blocked", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const empty = await browser.page("/clients");
    expect(empty).toContain("Atelier Exemple");
    expect(empty).toContain('<span class="badge badge-warn">pas prêt</span>');
    // « Nouveau client » opens a dialog, without script.
    expect(empty).toContain('popovertarget="new-client"');
    expect(empty).toContain('id="new-client" popover="auto"');
    readyClient(1);
    await clientStates.sync();
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    // Until the gateway confirmed the new balance.
    expect(await browser.page("/clients")).toContain(
      '<span class="badge badge-info">en attente</span>',
    );
    await clientStates.sync();
    const ready = await browser.page("/clients");
    expect(ready).toContain("100,00");
    expect(ready).toContain('<span class="badge badge-ok">actif</span>');
    ledger.adjust(1, {
      hundredths: -20_000,
      note: "Spent",
      idempotencyKey: "form-0001",
    });
    await clientStates.sync();
    expect(await browser.page("/clients")).toContain(
      '<span class="badge badge-error">bloqué</span>',
    );
  });

  it("records an invoice reference: its credits are granted, the gateway is told", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const response = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50,00",
      credits: "100",
    });
    expect(response.headers.get("location")).toBe(
      `${base}/billing?ok=invoice-recorded`,
    );
    expect(ledger.balance(1)).toBe(10_000);
    expect(syncs).toBe(1);
    const page = await browser.page(`${base}/billing?ok=invoice-recorded`);
    expect(page).toContain("INV-2030-0001");
    expect(page).toContain("Facture enregistrée, crédits accordés.");
    await browser.form(`${base}/invoices/1/paid`, { paidOn: "2030-01-12" });
    expect(ledger.invoices(1)[0]?.paidOn).toBe("2030-01-12");
  });

  it("records an invoice from its amount before tax: its credits at the client's credit price, editable", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    const page = await browser.page(`${base}/billing`);
    const dialog = page.slice(
      page.indexOf('id="new-invoice"'),
      page.indexOf("</form>", page.indexOf('id="new-invoice"')),
    );
    expect(dialog).toContain("Montant HT (€)");
    expect(dialog).toContain("data-credits-from-amount");
    expect(dialog).toMatch(/name="creditPrice"[^>]*value="0,50"/);
    expect(dialog).toContain(
      "Relances au client à 30, 45 et 60 jours sans paiement.",
    );
    // Credits left empty: the amount ÷ the credit price.
    const recorded = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50,00",
      creditPrice: "0,50",
      credits: "",
    });
    expect(recorded.headers.get("location")).toBe(
      `${base}/billing?ok=invoice-recorded`,
    );
    expect(ledger.invoices(1)[0]).toMatchObject({
      amountCents: 5_000,
      creditsHundredths: 10_000,
    });
    // Credits typed win.
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0002",
      issuedOn: "2030-01-10",
      amount: "50,00",
      creditPrice: "0,50",
      credits: "95",
    });
    expect(ledger.invoices(1).map((i) => i.creditsHundredths)).toContain(9_500);
    // Neither credits nor a credit price: refused.
    const refused = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0003",
      issuedOn: "2030-01-10",
      amount: "50,00",
      creditPrice: "",
      credits: "",
    });
    expect(refused.headers.get("location")).toBe(
      `${base}/billing?error=invalid-invoice`,
    );
  });

  it("lets the operator turn invoice reminders off, said before the first one goes, balance alerts kept", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const settings = await browser.page("/settings");
    expect(settings).toContain("Relances des factures impayées");
    expect(settings).toContain('action="/settings/invoice-reminders"');
    now += 16 * MINUTE;
    await browser.page("/settings");
    expect(
      (
        await browser.form("/settings/invoice-reminders", {
          invoiceReminders: "off",
        })
      ).headers.get("location"),
    ).toBe("/reauth?next=%2Fsettings");
    expect(operatorSettings.invoiceRemindersOn()).toBe(true);
    now -= 16 * MINUTE;
    await browser.page("/settings");
    const off = await browser.form("/settings/invoice-reminders", {
      invoiceReminders: "off",
    });
    expect(off.headers.get("location")).toBe(
      "/settings?ok=invoice-reminders-set",
    );
    expect(operatorSettings.invoiceRemindersOn()).toBe(false);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "settings.invoice_reminders_set",
      details: { invoiceReminders: false },
    });
    expect(await browser.page("/audit")).toContain(
      "relances des factures : <strong>désactivées</strong>",
    );
    const billing = await browser.page(`${base}/billing`);
    expect(billing).toContain("Relances désactivées");
    expect(billing).toContain('<a href="/settings">Réglages</a>');
    expect(await browser.page("/settings")).toContain(
      "Les alertes de solde partent toujours.",
    );
    await browser.form("/settings/invoice-reminders", {
      invoiceReminders: "on",
    });
    expect(operatorSettings.invoiceRemindersOn()).toBe(true);
  });

  it("cancels an invoice by a credit note: no longer due nor listed to collect, its credits taken back", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50,00",
      credits: "100",
    });
    expect(await browser.page("/")).toContain("INV-2030-0001 à encaisser");
    const form = await browser.page(`${base}/billing`);
    // One way to a credit note: the invoice's « Annuler » opens the same dialog.
    expect(form).toContain('popovertarget="new-credit-note"');
    expect(form).not.toContain("/invoices/1/cancel");
    now += 16 * MINUTE;
    await browser.page(base);
    expect(
      (
        await browser.form(`${base}/credit-notes`, {
          invoiceId: "1",
          number: "CN-2030-0001",
          issuedOn: "2030-01-11",
          amount: "50,00",
          credits: "100",
          note: "Recorded for the wrong client",
        })
      ).headers.get("location"),
    ).toBe("/reauth?next=%2Fclients%2F1%2Fbilling");
    now -= 16 * MINUTE;
    await browser.page(base);
    const cancelled = await browser.form(`${base}/credit-notes`, {
      invoiceId: "1",
      number: "CN-2030-0001",
      issuedOn: "2030-01-11",
      amount: "50,00",
      credits: "100",
      note: "Recorded for the wrong client",
    });
    expect(cancelled.headers.get("location")).toBe(
      `${base}/billing?ok=invoice-cancelled`,
    );
    expect(ledger.balance(1)).toBe(0);
    expect(syncs).toBe(2);
    const page = await browser.page(`${base}/billing?ok=invoice-cancelled`);
    expect(page).toContain("annulée par l&#39;avoir CN-2030-0001");
    expect(page).not.toContain("Marquer payée");
    expect(await browser.page(base)).toMatch(
      /Impayé<\/dt><dd class="num">0,00\u00a0€/,
    );
    expect(await browser.page("/")).not.toContain("INV-2030-0001");
    expect(
      auditLog.entries().find((e) => e.action === "invoice.cancelled"),
    ).toMatchObject({ actor: "operator", details: { invoiceId: 1 } });
  });

  it("ties each menu and help bubble to the button right before it, so it opens under that button", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const page = await browser.page(`${base}/billing`);
    const panels = [
      ...page.matchAll(
        /<(?:div|span) id="([^"]+)" popover="auto" class="(?:menu|help-tip)"/g,
      ),
    ];
    expect(panels.map((m) => m[1])).toEqual(
      expect.arrayContaining(["other-operation", "help-invoices"]),
    );
    for (const panel of panels) {
      // The button that opens it is its previous sibling: CSS finds it there.
      const before = page.slice(0, panel.index);
      const button = before.slice(before.lastIndexOf("<button"));
      expect(button, panel[1]).toMatch(
        new RegExp(
          `^<button [^>]*popovertarget="${panel[1]}"[^>]*>[^<]*</button>$`,
        ),
      );
    }
    // The stylesheet's address is versioned by its content (#41): read it from the page.
    const cssPath = page.match(/href="(\/static\/admin\.[0-9a-f]+\.css)"/)?.[1];
    expect(cssPath).toBeDefined();
    const css = await (await browser.request(cssPath ?? "")).text();
    const anchored = css.slice(css.indexOf("@supports (anchor-name: --a)"));
    // A named anchor, not the invoker's implicit one that some Safari lack.
    const rule = (selector: string) =>
      anchored.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule("button:has\\(\\+ \\.menu:popover-open\\)")).toContain(
      "anchor-name: --menu-button",
    );
    expect(rule("\\n  \\.menu")).toContain("position-anchor: --menu-button");
    expect(rule("button:has\\(\\+ \\.help-tip:popover-open\\)")).toContain(
      "anchor-name: --help-button",
    );
    expect(rule("\\n  \\.help-tip")).toContain(
      "position-anchor: --help-button",
    );
  });

  it("shows invoices first, the other panels only once they have rows, the other operations in one menu", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const content = (page: string) =>
      page.split('<main class="content">')[1] ?? "";
    const empty = content(await browser.page(`${base}/billing`));
    expect(empty).toContain("<h2>Factures</h2>");
    for (const title of ["Ajustements", "Avoirs", "Relances et alertes"]) {
      expect(empty, title).not.toContain(`<h2>${title}</h2>`);
    }
    expect(empty).toContain('popovertarget="other-operation"');
    expect(empty).toContain('popovertarget="adjust"');
    expect(empty.match(/id="new-credit-note"/g)).toHaveLength(1);
    ledger.adjust(1, {
      hundredths: 1_000,
      note: "Credits offered",
      idempotencyKey: "form-0001",
    });
    const adjusted = content(await browser.page(`${base}/billing`));
    expect(adjusted.indexOf("<h2>Factures</h2>")).toBeLessThan(
      adjusted.indexOf("<h2>Ajustements</h2>"),
    );
    expect(adjusted).not.toContain("<h2>Avoirs</h2>");
  });

  it("refuses a credit note beyond what is left of the invoice it cancels", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50,00",
      credits: "100",
    });
    const refused = await browser.form(`${base}/credit-notes`, {
      number: "CN-2030-0001",
      issuedOn: "2030-01-11",
      amount: "60",
      credits: "10",
      note: "Too much",
      invoiceId: "1",
    });
    expect(refused.headers.get("location")).toBe(
      `${base}/billing?error=over-invoice`,
    );
    const partial = await browser.form(`${base}/credit-notes`, {
      number: "CN-2030-0001",
      issuedOn: "2030-01-11",
      amount: "20",
      credits: "40",
      note: "Part of the order cancelled",
      invoiceId: "1",
    });
    expect(partial.headers.get("location")).toBe(
      `${base}/billing?ok=credit-note-recorded`,
    );
    expect(await browser.page(`${base}/billing`)).toContain(
      "reste 30,00\u00a0€",
    );
  });

  it("refuses an adjustment without a note, and counts a form sent twice once", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const page = await browser.page(`${base}/billing`);
    const key = /name="idempotencyKey" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const missing = await browser.form(`${base}/adjustments`, {
      credits: "-2,50",
      note: " ",
      idempotencyKey: key,
    });
    expect(missing.headers.get("location")).toBe(
      `${base}/billing?error=invalid-adjustment`,
    );
    for (let i = 0; i < 2; i += 1) {
      await browser.form(`${base}/adjustments`, {
        credits: "-2,50",
        note: "Duplicate copy",
        idempotencyKey: key,
        confirmNegative: "yes",
      });
    }
    expect(ledger.balance(1)).toBe(-250);
    // A form sent again is a replay, never a new question.
    const again = await browser.form(`${base}/adjustments`, {
      credits: "-2,50",
      note: "Duplicate copy",
      idempotencyKey: key,
    });
    expect(again.headers.get("location")).toBe(
      `${base}/billing?ok=adjustment-replayed`,
    );
  });

  it("asks to confirm an adjustment that takes the balance below zero, and says the client will be mailed", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    const page = await browser.page(`${base}/billing`);
    const key = /name="idempotencyKey" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const fields = {
      credits: "-200",
      note: "Wrong client",
      idempotencyKey: key,
    };
    const asked = await browser.form(`${base}/adjustments`, fields);
    expect(asked.status).toBe(200);
    const question = await asked.text();
    expect(question).toContain("Solde après : -100,00 crédits.");
    expect(question).toContain(
      "Sous le seuil de blocage : appels refusés, mail au client.",
    );
    expect(question).toContain('name="confirmNegative" value="yes"');
    expect(question).toContain('value="Wrong client"');
    expect(ledger.balance(1)).toBe(10_000);
    await browser.form(`${base}/adjustments`, {
      ...fields,
      confirmNegative: "yes",
    });
    expect(ledger.balance(1)).toBe(-10_000);
  });

  it("asks to confirm an invoice whose price per credit is far from the client's tariff", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setPrice(1, {
      costMultipleThousandths: 3_000,
      creditPriceMicroEur: 1_000_000,
    });
    const invoice = {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "10",
      credits: "500",
    };
    const asked = await browser.form(`${base}/invoices`, invoice);
    expect(asked.status).toBe(200);
    const question = await asked.text();
    expect(question).toContain("0,02\u00a0€ le crédit");
    expect(question).toContain("1,00\u00a0€");
    expect(ledger.balance(1)).toBe(0);
    await browser.form(`${base}/invoices`, {
      ...invoice,
      confirmTariff: "yes",
    });
    expect(ledger.balance(1)).toBe(50_000);
    // At the client's tariff, no question.
    const fair = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0002",
      issuedOn: "2030-01-10",
      amount: "100",
      credits: "100",
    });
    expect(fair.headers.get("location")).toBe(
      `${base}/billing?ok=invoice-recorded`,
    );
  });

  it("charts the client's balance and dates its blocking threshold at the last 30 days' pace", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    clients.attachApp(1, "sample-app-preprod");
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    expect(await browser.page(base)).toContain(
      "Aucune consommation sur 30 jours.",
    );
    ledger.recordReports([
      {
        id: 1,
        app: "sample-app-preprod",
        copyRef: FAKE_COPY_REF,
        attemptRef: "attempt-ref-000000002",
        finishedAt: "2030-01-15T08:00:00.000Z",
        reportedAt: "2030-01-15T08:00:01.000Z",
        costMicroUsd: 1_250_000,
        calls: 3,
        callsWithUnknownCost: 0,
      },
    ]);
    ledger.debitPendingReports();
    const page = await browser.page(base);
    expect(page).toContain(
      'aria-labelledby="balance-trend-title balance-trend-desc"',
    );
    // 5 credits in 30 days; 95 credits last 570 days from 2030-01-15.
    expect(page).toContain("Seuil de blocage vers le 08/08/2031");
    expect(page).toContain("<td>15/01/2030</td>");
    expect(page).toMatch(
      /<dt>Consommé en janvier<\/dt><dd class="num">5,00 cr\.<\/dd>/,
    );
  });

  it("shows each copy's calls debited over syncs on one line, and each sync's internal calls as « Appels hors copie »", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    clients.attachApp(1, "sample-app-preprod");
    ledger.startDebitingCalls(10);
    const copy = (copyRef: string, costMicroUsd: number) => ({
      app: "sample-app-preprod",
      copyRef,
      completedCalls: 1,
      costMicroUsd,
      completedCallsWithUnknownCost: 0,
      failedCalls: 0,
      lastEndedAt: "2030-01-15T08:00:00.000Z",
    });
    ledger.recordEndedCalls({
      after: 10,
      throughUsageId: 20,
      copies: [copy(FAKE_COPY_REF, 250_000), copy("internal", 250_000)],
    });
    ledger.recordEndedCalls({
      after: 20,
      throughUsageId: 30,
      copies: [copy(FAKE_COPY_REF, 500_000), copy("internal", 500_000)],
    });
    ledger.debitPendingCalls();
    const statement = await browser.page(`${base}/statement?month=2030-01`);
    expect(statement.match(/Appels hors copie/g)).toHaveLength(2);
    expect(statement.match(new RegExp(FAKE_COPY_REF, "g"))).toHaveLength(1);
    expect(statement).toContain("(non signalée)");
    // The copy's two debits, 1 and 2 credits, summed.
    expect(statement).toContain("3,00");
    const ledgerPage = await browser.page(`${base}/ledger`);
    expect(ledgerPage).toContain("Appels hors copie");
  });

  it("reaches the monthly statement from a « Relevés » tab, and the history of credits from it and from « Facturation »", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const overview = await browser.page(base);
    expect(overview).toContain(`<a href="${base}/statement">Relevés</a>`);
    const statement = await browser.page(`${base}/statement`);
    expect(statement).toContain(
      `<a href="${base}/statement" aria-current="page">Relevés</a>`,
    );
    expect(statement).toContain(
      `<a href="${base}/ledger">Historique des crédits</a>`,
    );
    const billing = await browser.page(`${base}/billing`);
    expect(billing).toContain(
      `<a href="${base}/ledger">Historique des crédits</a>`,
    );
    const history = await browser.page(`${base}/ledger`);
    expect(history).toContain("<h1>Historique des crédits</h1>");
    expect(history).toContain(
      `<a href="${base}/statement" aria-current="page">Relevés</a>`,
    );
    for (const page of [overview, statement, billing, history]) {
      expect(page).not.toContain("Registre");
    }
  });

  it("shows the ledger and gives a copy's debit back from it", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    clients.attachApp(1, "sample-app-preprod");
    ledger.recordReports([
      {
        id: 1,
        app: "sample-app-preprod",
        copyRef: FAKE_COPY_REF,
        attemptRef: "attempt-ref-000000002",
        finishedAt: "2030-01-15T08:00:00.000Z",
        reportedAt: "2030-01-15T08:00:01.000Z",
        costMicroUsd: 1_250_000,
        calls: 3,
        callsWithUnknownCost: 0,
      },
    ]);
    ledger.debitPendingReports();
    const page = await browser.page(`${base}/ledger`);
    expect(page).toContain(FAKE_COPY_REF);
    expect(page).toContain("-5,00");
    expect(page).toContain('id="movement-1"');
    // From « Consommation », a copy leads to its debit.
    const usage = await browser.page("/usage?month=2030-01");
    expect(usage).toContain('href="/clients/1/ledger#movement-1"');
    expect(usage).toContain("débitée : 5,00 crédits");
    const refund = await browser.form(`${base}/refunds`, {
      movementId: "1",
      note: "Processed twice",
    });
    expect(refund.headers.get("location")).toBe(`${base}/ledger?ok=refunded`);
    expect(ledger.balance(1)).toBe(0);
    const statement = await browser.page(`${base}/statement?month=2030-01`);
    expect(statement).toContain("(remboursée)");
    const exported = await browser.request(
      `${base}/statement/export?month=2030-01`,
    );
    // For a French spreadsheet: a BOM, `;` between fields, decimal commas.
    expect(exported.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(exported.headers.get("content-disposition")).toBe(
      'attachment; filename="releve-1-2030-01.csv"',
    );
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await exported.arrayBuffer(),
    );
    expect(text.startsWith("\uFEFF")).toBe(true);
    const lines = text.slice(1).trimEnd().split("\r\n");
    expect(lines[0]?.split(";")).toEqual([
      "Date",
      "App",
      "Référence de copie",
      "Référence de tentative",
      "Appels",
      "Appels sans coût connu",
      "Coût (USD)",
      "1 USD en €",
      "Coût (€)",
      "Multiple du coût",
      "Prix du crédit (€)",
      "Crédits débités",
      "Valeur des crédits (€)",
      "Remboursée",
    ]);
    expect(lines[1]?.split(";")).toEqual([
      "15/01/2030 09:00",
      "sample-app-preprod",
      FAKE_COPY_REF,
      "attempt-ref-000000002",
      "3",
      "0",
      "1,250000",
      "0,800000",
      "1,000000",
      "2,500",
      "0,500000",
      "5,00",
      "2,500000",
      "oui",
    ]);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "statement.exported",
      details: { clientId: 1, month: "2030-01", lines: 1 },
    });
  });

  it("writes counts in French, singular under 2, never « (s) »", async () => {
    const browser = await signedInBrowser();
    await withClient(browser);
    for (const path of [
      "/?month=2030-01",
      "/clients",
      "/clients/1",
      "/keys",
      "/security",
      "/prices",
      "/usage?month=2030-01",
      "/audit",
    ]) {
      const page = await browser.page(path);
      expect(page, path).not.toContain("(s)");
    }
  });

  it("gives each client one standing: the sidebar's dot says what the list's badge says", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const dot = (page: string) =>
      /class="side-client"[\s\S]*?aria-label="([^"]+)"/.exec(page)?.[1];
    const badge = (page: string) =>
      /<td><span class="badge [^"]+">([^<]+)<\/span><\/td>/.exec(page)?.[1];
    const fresh = await browser.page("/clients");
    expect(fresh).toContain('title="Solde : 0,00 crédit"');
    expect(fresh).not.toContain("à droite");
    expect([dot(fresh), badge(fresh)]).toEqual(["pas prêt", "pas prêt"]);
    readyClient(1);
    await browser.form(`${base}/settings`, settingsForm);
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    await clientStates.sync();
    const ready = await browser.page("/clients");
    expect([dot(ready), badge(ready)]).toEqual(["actif", "actif"]);
    // Under the alert threshold, above the blocking one: low, not exhausted.
    ledger.adjust(1, {
      hundredths: -9_500,
      note: "Spent",
      idempotencyKey: "form-0001",
    });
    await clientStates.sync();
    const low = await browser.page("/clients");
    expect([dot(low), badge(low)]).toEqual(["solde bas", "solde bas"]);
    // An overdraft allowed: at zero, the calls still pass.
    ledger.adjust(1, {
      hundredths: -500,
      note: "Spent",
      idempotencyKey: "form-0002",
    });
    await clientStates.sync();
    const overview = await browser.page("/?month=2030-01");
    expect(overview).toContain("solde sous le seuil d&#39;alerte");
    expect(overview).not.toContain("appels refusés");
    ledger.adjust(1, {
      hundredths: -501,
      note: "Spent",
      idempotencyKey: "form-0003",
    });
    await clientStates.sync();
    const blocked = await browser.page("/clients");
    expect([dot(blocked), badge(blocked)]).toEqual(["bloqué", "bloqué"]);
    expect(await browser.page("/?month=2030-01")).toContain(
      "solde sous le seuil de blocage, appels refusés",
    );
  });

  it("draws a new client's balance from its first days, with whole ticks", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const page = await browser.page(base);
    expect(page).toContain("jour par jour depuis le 09/01/2030");
    expect(page).not.toMatch(/>\d+,\d*\.\d+</);
  });

  it("still lists an adjustment after hundreds of debits", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    readyClient(1);
    ledger.adjust(1, {
      hundredths: 500,
      note: "Welcome credits",
      idempotencyKey: "form-0001",
    });
    ledger.startDebitingCalls(1);
    ledger.recordEndedCalls({
      after: 1,
      throughUsageId: 500,
      copies: Array.from({ length: 201 }, (_, copy) => ({
        app: "sample-app-preprod",
        copyRef: `copy-ref-000000000000${String(copy).padStart(4, "0")}`,
        completedCalls: 1,
        costMicroUsd: 2_500,
        completedCallsWithUnknownCost: 0,
        failedCalls: 0,
        lastEndedAt: new Date(now).toISOString(),
      })),
    });
    expect(ledger.debitPendingCalls()).toEqual({ debited: 201 });
    expect(await browser.page(`${base}/billing`)).toContain("Welcome credits");
  });

  it("lists the adjustments with the credit notes", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    ledger.adjust(1, {
      hundredths: 250,
      note: "Goodwill gesture",
      idempotencyKey: "form-0001",
    });
    const page = await browser.page(`${base}/billing`);
    expect(page).toContain("Goodwill gesture");
    expect(page).toContain("+2,50");
  });

  it("never rounds a credit price: the tariff's history, the audit log, an invoice to confirm", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 104_000,
    });
    expect(await browser.page(`${base}/settings/history`)).toContain(
      '<td class="num">0,104\u00a0€</td>',
    );
    expect(await browser.page("/audit")).toContain(
      "prix du crédit : <strong>0,104\u00a0€</strong>",
    );
    await browser.page(`${base}/billing`);
    const asked = await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "9,20",
      credits: "100",
    });
    expect(await asked.text()).toContain(
      "0,092\u00a0€ le crédit, tarif 0,104\u00a0€",
    );
  });

  it("keeps the settings typed when it refuses them", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    await browser.page(`${base}/settings`);
    const refused = await browser.form(`${base}/settings`, {
      ...settingsForm,
      costMultiple: "2,5x",
      creditPrice: "0,75",
      notes: "Typed note",
    });
    expect(refused.status).toBe(400);
    const page = await refused.text();
    expect(page).toContain('value="2,5x"');
    expect(page).toContain('value="0,75"');
    expect(page).toContain('value="Typed note"');
    expect(clients.prices(1)).toEqual([]);
    expect(clients.get(1)?.notes).toBe("");
  });

  it("saves tariff, thresholds and contact details with one button, a new tariff version only when it changes", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const form = await browser.page(`${base}/settings`);
    expect(form).not.toContain("<details");
    // One button saves the tab; the other one signs out.
    expect(form.match(/type="submit"/g)?.length).toBe(2);
    expect(form).toContain(">Enregistrer</button>");
    const saved = await browser.form(`${base}/settings`, settingsForm);
    expect(saved.headers.get("location")).toBe(
      `${base}/settings?ok=settings-saved`,
    );
    expect(clients.get(1)).toMatchObject({
      lowBalanceThresholdHundredths: 1_000,
      blockingThresholdHundredths: -500,
      notes: "Fictitious client",
    });
    expect(clients.prices(1)).toMatchObject([
      { costMultipleThousandths: 2_500, creditPriceMicroEur: 500_000 },
    ]);
    expect(syncs).toBe(1);
    // The form as shown, sent again: nothing changes, no new version.
    const shown = await browser.page(`${base}/settings`);
    expect(shown).toContain('value="0,50"');
    expect(shown).toContain('value="2,5"');
    expect(shown).toContain('value="-5,00"');
    await browser.form(`${base}/settings`, {
      ...settingsForm,
      creditPrice: "0,50",
      blockingThreshold: "-5,00",
    });
    expect(clients.prices(1)).toHaveLength(1);
    expect(syncs).toBe(1);
    now += MINUTE;
    await browser.form(`${base}/settings`, {
      ...settingsForm,
      creditPrice: "0,60",
    });
    expect(clients.prices(1).map((p) => p.creditPriceMicroEur)).toEqual([
      600_000, 500_000,
    ]);
    const history = await browser.page(`${base}/settings/history`);
    expect(history).toContain("0,60\u00a0€");
    expect(history).toContain("0,50\u00a0€");
    expect(
      auditLog.entries({ limit: 10 }).map((entry) => entry.action),
    ).toEqual(expect.arrayContaining(["client.updated", "client.price_set"]));
  });

  it("escapes what the operator typed", async () => {
    const browser = await signedInBrowser();
    await browser.page("/clients");
    await browser.form("/clients", {
      name: "<script>alert(1)</script>",
      billingEmail: "billing@client.example",
      ...newClientThresholds,
    });
    const page = await browser.page("/clients");
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;");
  });

  it("sets a blocking threshold per client, possibly negative, never under the floor", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    const set = await browser.form(`${base}/settings`, {
      ...settingsForm,
      blockingThreshold: "-5",
    });
    expect(set.headers.get("location")).toBe(
      `${base}/settings?ok=settings-saved`,
    );
    expect(clients.get(1)?.blockingThresholdHundredths).toBe(-500);
    const page = await browser.page(`${base}/settings`);
    expect(page).toContain("Seuil de blocage");
    expect(page).toContain("plancher : -50,00");
    const under = await browser.form(`${base}/settings`, {
      ...settingsForm,
      blockingThreshold: "-50,01",
    });
    expect(under.status).toBe(400);
    expect(await under.text()).toContain("Seuil de blocage sous le plancher.");
    expect(clients.get(1)?.blockingThresholdHundredths).toBe(-500);
  });

  it("shows a change as pending until the gateway confirmed its version", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    expect(await browser.page(base)).toContain(
      "Rien d&#39;envoyé à la passerelle : tarif et taux manquent.",
    );
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    await clientStates.sync();
    expect(await browser.page(base)).toContain("À jour sur la passerelle.");
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    expect(await browser.page(base)).toContain("En attente de la passerelle");
    gateway.failWith = 503;
    await clientStates.sync().catch(() => undefined);
    expect(await browser.page(base)).toContain("En attente de la passerelle");
    gateway.failWith = null;
    await clientStates.sync();
    expect(await browser.page(base)).toContain("À jour sur la passerelle.");
    expect(gateway.clientStates).toMatchObject([
      { clientId: 1, version: 2, balanceHundredths: 10_000 },
    ]);
  });

  it("restarts the versions above the gateway's after a passkey check, once the operator checked them", async () => {
    const browser = await signedInBrowser();
    const base = await withClient(browser);
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    // The admin was restored from a backup older than the gateway's state.
    gateway.clientStates = [
      {
        clientId: 1,
        version: 7,
        balanceHundredths: 2_000,
        blockingThresholdHundredths: 0,
        rateHundredthsPerMillionUsd: 400_000_000,
        apps: [],
      },
    ];
    await clientStates.sync();
    const page = await browser.page(base);
    expect(page).toContain("La passerelle est en avance sur l&#39;admin");
    expect(page).not.toContain("version 7");
    expect(page).toContain("Reprendre au-dessus de la passerelle");
    now += 16 * MINUTE;
    const stale = await browser.form("/client-states/restart", {});
    expect(stale.headers.get("location")).toBe("/reauth?next=%2Fclients");
    now -= 16 * MINUTE;
    const restarted = await browser.form("/client-states/restart", {});
    expect(restarted.headers.get("location")).toBe(
      "/clients?ok=client-states-restarted",
    );
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "client_states.restarted",
      details: { clients: 1 },
    });
    expect(syncs).toBeGreaterThan(0);
    await clientStates.sync();
    expect(gateway.clientStates).toMatchObject([
      { clientId: 1, version: 8, balanceHundredths: 0 },
    ]);
  });

  it("answers 404 for a client that does not exist", async () => {
    const browser = await signedInBrowser();
    expect((await browser.request("/clients/99")).status).toBe(404);
  });
});

describe("admin: a client's apps, keys and readiness", () => {
  async function newClient(browser: Browser): Promise<string> {
    await browser.page("/clients");
    await browser.form("/clients", {
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      ...newClientThresholds,
    });
    await browser.page("/clients/1");
    return "/clients/1";
  }

  it("sets a new client up from its page alone, its apps added, keyed and signed in one step", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.setExchangeRate(800_000);
    // Priced from « Paramètres ».
    await browser.page(`${base}/settings`);
    await browser.form(`${base}/settings`, settingsForm);
    // « Ajouter une app »: a base name, prod and preprod ticked, the prod
    // signing key pasted now, the preprod's left for later.
    const apps = await browser.page(`${base}/apps`);
    expect(apps).toContain('popovertarget="new-app"');
    const dialog = apps.slice(apps.indexOf('id="new-app"'));
    expect(dialog).toContain('name="environments" value="prod"');
    expect(dialog).toContain('name="environments" value="preprod"');
    expect(dialog).toContain('name="signingKey.prod"');
    const publicKey = generateRequestSigningKeys().publicKey;
    const added = await browser.form(`${base}/apps`, {
      name: "sample-app",
      environments: ["prod", "preprod"],
      "signingKey.prod": publicKey,
      "signingKey.preprod": "",
    });
    // Post, redirect, get: the keys never in the URL.
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe(`${base}/apps?ok=apps-added`);
    expect(clients.get(1)?.apps).toEqual([
      "sample-app-preprod",
      "sample-app-prod",
    ]);
    // An app key for the app that had none; the preprod's existing key kept.
    expect(gateway.keys.map((key) => [key.id, key.app])).toEqual([
      [1, "sample-app-preprod"],
      [2, "sample-app-prod"],
    ]);
    expect(gateway.keys[1]?.limits).toEqual(DEFAULT_APP_KEY_LIMITS);
    expect(gateway.signingKeys).toMatchObject([
      { id: 1, app: "sample-app-prod", publicKey, revokedAt: null },
    ]);
    const once = await browser.request(`${base}/apps?ok=apps-added`);
    expect(once.headers.get("cache-control")).toBe("no-store");
    const shown = await once.text();
    expect(shown).toContain(`mtr_${"k".repeat(42)}2`);
    // In the client's Apps tab, not on a page of its own.
    expect(shown).toContain(
      `<a href="${base}/apps" aria-current="page">Apps</a>`,
    );
    // « Limites » and the other key actions stay at hand.
    expect(shown).toContain(`href="${base}/app-keys/2/limits"`);
    expect(shown).toContain(`action="${base}/apps/sample-app-prod/app-keys"`);
    expect(shown).toContain(
      `action="${base}/apps/sample-app-preprod/signing-keys"`,
    );
    // Reloaded: neither shown again nor created again.
    const reloaded = await browser.page(`${base}/apps?ok=apps-added`);
    expect(reloaded).not.toContain(`mtr_${"k".repeat(42)}2`);
    expect(gateway.keys).toHaveLength(2);
    // A new key of an app from its panel is shown once too.
    const created = await browser.form(
      `${base}/apps/sample-app-preprod/app-keys`,
    );
    expect(created.headers.get("location")).toBe(
      `${base}/apps?ok=app-key-created`,
    );
    expect(await browser.page(`${base}/apps?ok=app-key-created`)).toContain(
      `mtr_${"k".repeat(42)}3`,
    );
    // The preprod's signing key, later; the dialog says where it comes from.
    expect(shown).toContain(
      "L&#39;app crée sa paire de clés, garde la clé privée et vous envoie la clé publique.",
    );
    const signed = await browser.form(
      `${base}/apps/sample-app-preprod/signing-keys`,
      { publicKey: generateRequestSigningKeys().publicKey },
    );
    expect(signed.headers.get("location")).toBe(
      `${base}/apps?ok=signing-key-added`,
    );
    // Credited from « Facturation ».
    await browser.page(`${base}/billing`);
    await browser.form(`${base}/invoices`, {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "100",
    });
    await clientStates.sync();
    const overview = await browser.page(base);
    expect(overview).toContain("Prêt : rien ne manque.");
    expect(overview).toContain("À jour sur la passerelle.");
    expect(overview).not.toContain("version 1");
    expect(overview).toContain('<span class="badge badge-ok">actif</span>');
    expect(
      auditLog
        .entries({ limit: 20 })
        .map((entry) => ({ action: entry.action, details: entry.details })),
    ).toEqual(
      expect.arrayContaining(
        ["client.app_attached", "app_key.created", "app_signing_key.added"].map(
          (action) => ({
            action,
            details: expect.objectContaining({ app: "sample-app-prod" }),
          }),
        ),
      ),
    );
    // No folded form on any tab of the client.
    for (const tab of ["", "/apps", "/settings", "/billing"]) {
      const content = (await browser.page(`${base}${tab}`)).split(
        '<main class="content">',
      )[1];
      expect(content, tab).not.toMatch(/<details(?! class="chart-data")/);
    }
  });

  it("says what a new client lacks, each item linked to where to fix it", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    const page = await browser.page(base);
    expect(page).toContain("Ce qui manque");
    expect(page).toContain('<a href="/settings">Fixer le taux</a>');
    expect(page).toContain(`<a href="${base}/settings">Fixer le tarif</a>`);
    expect(page).toContain(`<a href="${base}/apps">Régler les apps</a>`);
    expect(page).toContain("Rien d&#39;envoyé à la passerelle");
    // An app with an app key but no signing key is not enough.
    readyClient(1);
    gateway.signingKeys.length = 0;
    await clientStates.sync();
    const half = await browser.page(base);
    expect(half).toContain(`<a href="${base}/apps">Régler les apps</a>`);
    expect(half).not.toContain("Fixer le tarif");
    expect(await browser.page(`${base}/apps`)).toContain(
      "sans clé de signature",
    );
    // Under the blocking threshold, the gateway refuses its calls.
    ledger.adjust(1, {
      hundredths: -100,
      note: "Spent",
      idempotencyKey: "form-0001",
    });
    expect(await browser.page(base)).toContain(
      "Solde sous le seuil de blocage",
    );
  });

  it("revokes the keys of the client's apps only, after a passkey check, journaled", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    readyClient(1);
    clients.create({
      name: "Autre Exemple",
      billingEmail: "billing@other.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    clients.attachApp(2, "sample-app-prod");
    gateway.keys.push({
      ...(gateway.keys[0] as AppKeyListing),
      id: 2,
      app: "sample-app-prod",
    });
    await browser.page(`${base}/apps`);
    // A key of another client's app is not this client's to revoke.
    const other = await browser.form(`${base}/app-keys/2/revoke`);
    expect(other.headers.get("location")).toBe(
      `${base}/apps?error=key-missing`,
    );
    expect(gateway.keys[1]?.revokedAt).toBeNull();
    // Nor is an app of another client keyed from this one.
    const foreign = await browser.form(`${base}/apps/sample-app-prod/app-keys`);
    expect(foreign.headers.get("location")).toBe(
      `${base}/apps?error=invalid-app`,
    );
    expect(gateway.keys).toHaveLength(2);
    now += 16 * MINUTE;
    const stale = await browser.form(`${base}/app-keys/1/revoke`);
    expect(stale.headers.get("location")).toBe(
      "/reauth?next=%2Fclients%2F1%2Fapps",
    );
    now -= 16 * MINUTE;
    const revoked = await browser.form(`${base}/app-keys/1/revoke`);
    expect(revoked.headers.get("location")).toBe(
      `${base}/apps?ok=app-key-revoked`,
    );
    expect(gateway.keys[0]?.revokedAt).not.toBeNull();
    const unsigned = await browser.form(`${base}/signing-keys/1/revoke`);
    expect(unsigned.headers.get("location")).toBe(
      `${base}/apps?ok=signing-key-revoked`,
    );
    expect(gateway.signingKeys[0]?.revokedAt).not.toBeNull();
    expect(auditLog.entries({ limit: 2 }).map((entry) => entry.action)).toEqual(
      ["app_signing_key.revoked", "app_key.revoked"],
    );
  });

  it("refuses an app attached to another client, a bad name, or a key the gateway does not take", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.create({
      name: "Autre Exemple",
      billingEmail: "billing@other.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    clients.attachApp(2, "sample-app-prod");
    await browser.page(`${base}/apps`);
    const add = (fields: Record<string, string | readonly string[]>) =>
      browser
        .form(`${base}/apps`, { environments: ["prod", "preprod"], ...fields })
        .then((response) => response.headers.get("location"));
    // Nothing attached nor keyed when one of the apps is another client's.
    expect(await add({ name: "sample-app" })).toBe(
      `${base}/apps?error=app-taken`,
    );
    expect(clients.get(1)?.apps).toEqual([]);
    expect(gateway.keys).toHaveLength(1);
    expect(await add({ name: "Some App!" })).toBe(
      `${base}/apps?error=invalid-app`,
    );
    expect(await add({ name: "sample-app", environments: [] })).toBe(
      `${base}/apps?error=invalid-app`,
    );
    // A signing key for an environment not ticked.
    expect(
      await add({
        name: "other-app",
        environments: ["prod"],
        "signingKey.preprod": generateRequestSigningKeys().publicKey,
      }),
    ).toBe(`${base}/apps?error=signing-key-unticked`);
    expect(clients.get(1)?.apps).toEqual([]);
    // A signing key the gateway refuses: the apps and their keys are made,
    // the key is shown once, the signing key is to add again.
    expect(
      await add({
        name: "other-app",
        environments: ["prod"],
        "signingKey.prod": "not-a-key",
      }),
    ).toBe(`${base}/apps?error=invalid-signing-key`);
    expect(clients.get(1)?.apps).toEqual(["other-app-prod"]);
    expect(gateway.signingKeys).toEqual([]);
    expect(
      await browser.page(`${base}/apps?error=invalid-signing-key`),
    ).toContain(`mtr_${"k".repeat(42)}2`);
    const refused = await browser.form(
      `${base}/apps/other-app-prod/signing-keys`,
      { publicKey: "not-a-key" },
    );
    expect(refused.headers.get("location")).toBe(
      `${base}/apps?error=invalid-signing-key`,
    );
    expect(gateway.signingKeys).toEqual([]);
  });

  it("warns that detaching an app refuses its AI calls at once", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.attachApp(1, "sample-app-preprod");
    const page = await browser.page(`${base}/apps`);
    const start = page.indexOf(`action="${base}/apps/detach"`);
    const form = page.slice(start, page.indexOf("</form>", start));
    expect(form).toContain(
      'data-confirm="Détacher sample-app-preprod ? Ses appels d&#39;IA seront refusés aussitôt, jusqu&#39;à ce qu&#39;elle soit rattachée à un client."',
    );
    expect(form).toContain('<button type="submit" class="danger small">');
  });

  it("shows every key made before a page could show it: a form sent twice, a gateway lost between two apps", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.attachApp(1, "sample-app-preprod");
    await browser.page(`${base}/apps`);
    const generate = `${base}/apps/sample-app-preprod/app-keys`;
    await browser.form(generate);
    await browser.form(generate);
    const both = await browser.page(`${base}/apps?ok=app-key-created`);
    expect(both).toContain(`mtr_${"k".repeat(42)}2`);
    expect(both).toContain(`mtr_${"k".repeat(42)}3`);

    // The gateway makes the prod key, then stops answering.
    const push = gateway.keys.push.bind(gateway.keys);
    gateway.keys.push = (...added) => {
      gateway.failWith = 503;
      return push(...added);
    };
    const cut = await browser.form(`${base}/apps`, {
      name: "other-app",
      environments: ["prod", "preprod"],
    });
    expect(cut.status).toBe(503);
    gateway.keys.push = push;
    gateway.failWith = null;
    const again = await browser.form(`${base}/apps`, {
      name: "other-app",
      environments: ["prod", "preprod"],
    });
    expect(again.headers.get("location")).toBe(`${base}/apps?ok=apps-added`);
    const shown = await browser.page(`${base}/apps?ok=apps-added`);
    expect(gateway.keys.slice(3).map((key) => key.app)).toEqual([
      "other-app-prod",
      "other-app-preprod",
    ]);
    expect(shown).toContain(`mtr_${"k".repeat(42)}4`);
    expect(shown).toContain(`mtr_${"k".repeat(42)}5`);
  });

  it("offers the apps with a key and no client when adding one", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    const page = await browser.page(`${base}/apps`);
    // By their base name: the environment is ticked.
    expect(page).toContain('<option value="sample-app">');
  });

  it("sets a key's limits within the client's page, and sends back to its apps", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.attachApp(1, "sample-app-preprod");
    const apps = await browser.page(`${base}/apps`);
    expect(apps).toContain(`href="${base}/app-keys/1/limits"`);
    const page = await browser.page(`${base}/app-keys/1/limits`);
    expect(page).toContain(`<a href="${base}">Atelier Exemple</a>`);
    expect(page).toContain(
      `<a href="${base}/apps" aria-current="page">Apps</a>`,
    );
    const fields = {
      safetyCapPerDay: "15",
      safetyCapPer30Days: "150",
      reservedCostPerCall: "1",
      operationsMode: "all",
      models: "",
    };
    now += 16 * MINUTE;
    const stale = await browser.form(`${base}/app-keys/1/limits`, fields);
    expect(stale.headers.get("location")).toBe(
      "/reauth?next=%2Fclients%2F1%2Fapp-keys%2F1%2Flimits",
    );
    now -= 16 * MINUTE;
    const refused = await browser.form(`${base}/app-keys/1/limits`, {
      ...fields,
      safetyCapPerDay: "x",
    });
    expect(refused.status).toBe(400);
    const saved = await browser.form(`${base}/app-keys/1/limits`, fields);
    expect(saved.headers.get("location")).toBe(`${base}/apps?ok=limits-set`);
    expect(gateway.keys[0]?.limits?.safetyCapPerDayMicroUsd).toBe(15_000_000);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      action: "app_key.limits_set",
      details: { keyId: 1, app: "sample-app-preprod" },
    });
    // A key of an app the client does not hold is not its to set.
    gateway.keys.push({
      ...(gateway.keys[0] as AppKeyListing),
      id: 2,
      app: "sample-app-prod",
    });
    expect((await browser.request(`${base}/app-keys/2/limits`)).status).toBe(
      303,
    );
  });

  it("says when the gateway cannot be read, and lists no key", async () => {
    const browser = await signedInBrowser();
    const base = await newClient(browser);
    clients.attachApp(1, "sample-app-preprod");
    gateway.failWith = 503;
    const page = await browser.page(`${base}/apps`);
    expect(page).toContain("Passerelle injoignable : clés des apps inconnues.");
    expect(await browser.page(base)).toContain(
      "Passerelle injoignable : clés des apps inconnues.",
    );
    expect(await browser.page("/clients")).toContain(
      "Passerelle injoignable : l&#39;état des apps manque.",
    );
  });
});

describe("admin: apps overview", () => {
  it("finds an app's last call in the month before, early in a month", async () => {
    now = Date.UTC(2030, 1, 2, 8, 0, 0);
    const browser = await signedInBrowser();
    const page = await browser.page("/keys");
    expect(
      page
        .slice(page.indexOf("<code>sample-app-preprod</code>"))
        .split("</tr>")[0],
    ).toContain("03/01/2030");
  });

  it("lists every app with its client, active keys, last call and readiness", async () => {
    const browser = await signedInBrowser();
    clients.create({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    readyClient(1);
    gateway.keys.push({
      ...(gateway.keys[0] as AppKeyListing),
      id: 2,
      app: "sample-app-loose",
    });
    const page = await browser.page("/keys");
    const row = (app: string) =>
      page.slice(page.indexOf(`<code>${app}</code>`)).split("</tr>")[0] ?? "";
    expect(row("sample-app-preprod")).toContain(
      '<a href="/clients/1/apps">Atelier Exemple</a>',
    );
    expect(row("sample-app-preprod")).toContain("03/01/2030");
    expect(row("sample-app-preprod")).toContain(
      '<span class="badge badge-ok">prête</span>',
    );
    expect(row("sample-app-loose")).toContain("non rattachée");
    expect(row("sample-app-loose")).toContain("pas prête");
    // An app with calls this month whose last copy is not listed.
    clients.attachApp(1, "sample-app-prod");
    const again = await browser.page("/keys");
    expect(
      again
        .slice(again.indexOf("<code>sample-app-prod</code>"))
        .split("</tr>")[0],
    ).toContain("ce mois-ci");
  });
});

describe("admin: settings", () => {
  it("sets a new USD to EUR rate and keeps the history", async () => {
    const browser = await signedInBrowser();
    await browser.page("/settings");
    await browser.form("/settings/exchange-rates", { rate: "0,80" });
    now += MINUTE;
    await browser.form("/settings/exchange-rates", { rate: "0,85" });
    expect(clients.exchangeRates().map((r) => r.microEurPerUsd)).toEqual([
      850_000, 800_000,
    ]);
    const page = await browser.page("/settings");
    expect(page).toContain("1 USD = 0,85 €");
    expect(page).toContain("0,80");
    const invalid = await browser.form("/settings/exchange-rates", {
      rate: "0,1234567",
    });
    expect(invalid.headers.get("location")).toBe(
      "/settings?error=invalid-rate",
    );
  });

  it("shows the ECB rate in force, its source and the ECB's day, in the automatic mode", async () => {
    await exchangeRates.updateIfDue();
    const browser = await signedInBrowser();
    const page = await browser.page("/settings");
    expect(page).toContain("1 USD = 0,80 €");
    expect(page).toContain("BCE, taux du 14/01/2030");
    expect(page).toContain("Mode : <strong>automatique</strong>");
    expect(page).toContain("Lecture BCE du 15/01/2030 09:00");
    expect(page).toMatch(/value="auto" checked/);
  });

  it("sets a rate by hand in the manual mode, and switching back reads the ECB at once", async () => {
    await exchangeRates.updateIfDue();
    const browser = await signedInBrowser();
    await browser.page("/settings");
    now += MINUTE;
    const set = await browser.form("/settings/exchange-rates", {
      rate: "0,85",
    });
    expect(set.headers.get("location")).toBe("/settings?ok=rate-set");
    expect(exchangeRates.status().mode).toBe("manual");
    expect(syncs).toBe(1);
    let page = await browser.page("/settings");
    expect(page).toContain("1 USD = 0,85 €");
    expect(page).toContain("Mode : <strong>manuel</strong>");
    expect(page).toMatch(/value="manual" checked/);
    // The history names each version's source.
    expect(page).toMatch(/<td>BCE, taux du 14\/01\/2030<\/td>/);
    const back = await browser.form("/settings/exchange-rate-mode", {
      mode: "auto",
    });
    expect(back.headers.get("location")).toBe("/settings?ok=rate-mode-set");
    expect(exchangeRates.status().mode).toBe("auto");
    expect(rateUpdates).toBe(1);
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "exchange_rate.mode_set",
      details: { mode: "auto" },
    });
    page = await browser.page("/settings");
    expect(page).toContain("Mode : <strong>automatique</strong>");
    const journal = await browser.page("/audit");
    expect(journal).toContain("Mode du taux USD → EUR réglé");
    expect(journal).toContain("automatique");
    expect(journal).toContain("taux BCE du");
    const invalid = await browser.form("/settings/exchange-rate-mode", {
      mode: "weekly",
    });
    expect(invalid.headers.get("location")).toBe(
      "/settings?error=invalid-rate-mode",
    );
  });

  it("asks for a recent passkey check before switching the mode", async () => {
    const browser = await signedInBrowser();
    await browser.page("/settings");
    now += 16 * MINUTE;
    const response = await browser.form("/settings/exchange-rate-mode", {
      mode: "manual",
    });
    expect(response.headers.get("location")).toContain("/reauth");
    expect(exchangeRates.status().mode).toBe("auto");
  });

  it("sets the operator's name that signs the mails to clients, journaled", async () => {
    const browser = await signedInBrowser();
    expect(await browser.page("/settings")).toContain(
      "les mails aux clients finissent sans signature",
    );
    const response = await browser.form("/settings/operator", {
      operatorName: "  Exemple Conseil ",
    });
    expect(response.headers.get("location")).toBe("/settings?ok=operator-set");
    expect(operatorSettings.operatorName()).toBe("Exemple Conseil");
    expect(await browser.page("/settings")).toContain(
      'value="Exemple Conseil"',
    );
    expect(auditLog.entries({ limit: 1 })[0]).toMatchObject({
      actor: "operator",
      action: "settings.operator_name_set",
      details: { name: "Exemple Conseil" },
    });
  });

  it("says when no SMTP server is set", async () => {
    const browser = await signedInBrowser();
    const page = await browser.page("/settings");
    expect(page).toContain("Aucun serveur de mail : les relances attendent.");
    expect(page).not.toContain("SMTP_HOST");
    const response = await browser.form("/settings/test-mail");
    expect(response.headers.get("location")).toBe(
      "/settings?error=mail-not-configured",
    );
  });
});

describe("admin: app signing keys", () => {
  it("registers an app's public key on the gateway, then revokes it, and logs both", async () => {
    const browser = await signedInBrowser();
    await browser.page("/keys");
    const publicKey = generateRequestSigningKeys().publicKey;
    const added = await browser.form("/keys/signing-keys", {
      app: "sample-app-prod",
      publicKey,
    });
    expect(added.headers.get("location")).toBe("/keys?signing-key-added=1");
    expect(gateway.signingKeys).toMatchObject([
      { id: 1, app: "sample-app-prod", publicKey, revokedAt: null },
    ]);
    expect(await browser.page("/keys")).toContain(publicKey.slice(-16));
    await browser.form("/keys/signing-keys/1/revoke");
    expect(gateway.signingKeys[0]?.revokedAt).not.toBeNull();
    expect(auditLog.entries({ limit: 2 }).map((entry) => entry.action)).toEqual(
      ["app_signing_key.revoked", "app_signing_key.added"],
    );
  });

  it("refuses a key the gateway does not take", async () => {
    const browser = await signedInBrowser();
    await browser.page("/keys");
    const response = await browser.form("/keys/signing-keys", {
      app: "sample-app-prod",
      publicKey: "not-a-key",
    });
    expect(response.headers.get("location")).toBe(
      "/keys?invalid-signing-key=1",
    );
    expect(gateway.signingKeys).toEqual([]);
  });
});

describe("admin: ledger safeguards", () => {
  it("refuses an invoice above the ceiling of a movement", async () => {
    const browser = await signedInBrowser();
    await browser.page("/clients");
    await browser.form("/clients", {
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      ...newClientThresholds,
    });
    await browser.page("/clients/1");
    const response = await browser.form("/clients/1/invoices", {
      number: "INV-2030-0001",
      issuedOn: "2030-01-10",
      amount: "50",
      credits: "10000,01",
    });
    expect(response.headers.get("location")).toBe(
      "/clients/1/billing?error=over-limit",
    );
    expect(ledger.balance(1)).toBe(0);
  });

  it("shows copies of unknown cost as waiting, and debits their known cost once the operator accepts", async () => {
    const browser = await signedInBrowser();
    clients.create({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
    clients.setExchangeRate(800_000);
    clients.setPrice(1, {
      costMultipleThousandths: 2_500,
      creditPriceMicroEur: 500_000,
    });
    clients.attachApp(1, "sample-app-preprod");
    ledger.recordReports([
      {
        id: 1,
        app: "sample-app-preprod",
        copyRef: FAKE_COPY_REF,
        attemptRef: "attempt-ref-000000002",
        finishedAt: "2030-01-15T08:00:00.000Z",
        reportedAt: "2030-01-15T08:00:01.000Z",
        costMicroUsd: 1_250_000,
        calls: 3,
        callsWithUnknownCost: 1,
      },
    ]);
    ledger.debitPendingReports();
    const page = await browser.page("/clients/1");
    expect(page).toContain("des appels n&#39;ont pas de coût connu");
    expect(page).toContain("Débiter au coût connu");
    expect(ledger.balance(1)).toBe(0);
    const response = await browser.form("/clients/1/accept-known-cost");
    expect(response.headers.get("location")).toBe(
      "/clients/1?ok=known-cost-accepted",
    );
    ledger.debitPendingReports();
    expect(ledger.balance(1)).toBe(-500);
  });
});

describe("admin: command palette", () => {
  type PaletteItem = {
    kind: string;
    label: string;
    hint: string;
    href: string;
  };

  async function search(browser: Browser, q: string): Promise<PaletteItem[]> {
    const response = await browser.request(
      `/palette?q=${encodeURIComponent(q)}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    return ((await response.json()) as { items: PaletteItem[] }).items;
  }

  beforeEach(() => {
    clients.create({
      name: "Atelier Exemple",
      billingEmail: "billing@client.example",
      notes: "",
      lowBalanceThresholdHundredths: 0,
      blockingThresholdHundredths: 0,
      active: true,
    });
  });

  it("offers every screen and every client before anything is typed", async () => {
    const browser = await signedInBrowser();
    const items = await search(browser, "");
    expect(items.map((item) => item.href)).toEqual([
      "/",
      "/usage",
      "/clients",
      "/keys",
      "/settings",
      "/prices",
      "/security",
      "/audit",
      "/clients/1",
    ]);
  });

  it("finds screens and clients without minding case or accents", async () => {
    const browser = await signedInBrowser();
    expect(await search(browser, "securite")).toEqual([
      { kind: "screen", label: "Sécurité", hint: "g s", href: "/security" },
    ]);
    expect(await search(browser, "ATELIER")).toEqual([
      {
        kind: "client",
        label: "Atelier Exemple",
        hint: "0,00 crédits",
        href: "/clients/1",
      },
    ]);
  });

  it("finds app keys by app name, and copies by part of their ref", async () => {
    const browser = await signedInBrowser();
    expect(await search(browser, "preprod")).toEqual([
      {
        kind: "app-key",
        label: "sample-app-preprod",
        hint: "clé n° 1",
        href: "/keys#key-1",
      },
    ]);
    expect(await search(browser, "6d4a1e9")).toEqual([
      {
        kind: "copy",
        label: FAKE_COPY_REF,
        hint: "sample-app-preprod",
        href: `/usage?ref=${FAKE_COPY_REF}#copies`,
      },
    ]);
  });

  it("still finds screens and clients when the gateway is down", async () => {
    const browser = await signedInBrowser();
    gateway.failWith = 502;
    expect((await search(browser, "atelier")).map((i) => i.kind)).toEqual([
      "client",
    ]);
  });

  it("answers nothing outside a session", async () => {
    const response = await new Browser().request("/palette?q=atelier");
    expect(response.status).toBe(303);
    expect(await response.text()).not.toContain("Atelier");
  });
});

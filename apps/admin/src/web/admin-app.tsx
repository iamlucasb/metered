/** @jsxImportSource hono/jsx */
import {
  appNameSchema,
  monthSchema,
  refSearchSchema,
} from "@iamlucasb/metered-protocol";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import type { Child } from "hono/jsx";
import { z } from "zod";
import {
  ACKNOWLEDGEMENT_TOPIC,
  type Acknowledgements,
} from "../acknowledgements";
import type { AuditLog } from "../audit-log";
import type { Auth, Session } from "../auth";
import { operatorMonthMargin } from "../billing/margin";
import {
  appsOverview,
  clientStanding,
  type GatewayKeys,
  readinessInputOf,
} from "../billing/readiness";
import { type GatewayClient, GatewayUnavailableError } from "../gateway-client";
import type { OperatorSettings } from "../operator-settings";
import type { PriceBook } from "../prices/price-book";
import type { AdminEnv } from "./admin-env";
import {
  ReauthView,
  RecoveryCodesView,
  SetupView,
  SignInView,
} from "./auth-views";
import {
  addBillingRoutes,
  type Billing,
  readGatewayKeys,
} from "./billing-routes";
import { addClientAppRoutes } from "./client-app-routes";
import { compressAnswers } from "./compression";
import { isMaskedCsrfToken, maskCsrfToken } from "./csrf";
import { dayIn, monthOf, monthsUpTo } from "./format";
import { createKeyFlash } from "./key-flash";
import {
  keyLimitsFieldsOf,
  parseKeyLimitsForm,
  saveKeyLimits,
} from "./key-limits-form";
import {
  BarePage,
  type Notice,
  Page,
  type PageSession,
  type SidebarClient,
  THEME_SCRIPT_HASH,
} from "./layout";
import {
  AuditView,
  KeyLimitsView,
  KeysView,
  SecurityView,
} from "./operation-views";
import { paletteItems } from "./palette";
import { addPriceRoutes } from "./price-routes";
import { createRateLimiter } from "./rate-limit";
import { staticAsset } from "./static-assets";
import { type AppClient, OverviewView, UsageView } from "./usage-views";

export type AdminAppDependencies = {
  readonly auth: Auth;
  readonly auditLog: AuditLog;
  readonly gateway: GatewayClient;
  /** The clients, their credit ledger and the reminders. */
  readonly billing: Billing;
  /** Drafts, own prices and checks of the gateway's price list (ADR 0028). */
  readonly prices: PriceBook;
  /** What the operator marked seen under « À traiter ». */
  readonly acknowledgements: Acknowledgements;
  /** The operator's name that signs the mails. */
  readonly operatorSettings: OperatorSettings;
  /** The origin the operator opens; every change must come from it. */
  readonly origin: string;
  readonly now?: () => number;
  /** Requests per minute and per address on the sign-in routes. */
  readonly authRequestsPerMinute?: number;
  /** Error lines: their kind and reason, never a token, a key or a body. */
  readonly log?: (line: AdminLogLine) => void;
};

export type AdminLogLine = {
  readonly level: "error";
  readonly msg: "gateway unavailable" | "request failed";
  readonly reason: string;
};

/**
 * Scripts and styles from this origin only, no inline code but the theme
 * script, allowed by its hash; no frames, forms to this origin only.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src 'self' ${THEME_SCRIPT_HASH}`,
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;

/** The flash slot of a key made from « Apps », for an app without a client. */
const NO_CLIENT = 0;

/**
 * Where a passkey check may send the operator back to: a page of the admin,
 * as a path of this origin. `//host` would leave it.
 */
const NEXT_PAGE = /^\/(?:[a-z-]+(?:\/[a-z0-9-]+)*)?$/;

/** The largest request body the admin reads: forms and passkey responses. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

const setupStartSchema = z.object({ setupToken: z.string().max(128) });
const ceremonySchema = z.object({
  ceremonyId: z.string().max(64),
  response: z.unknown(),
});
const setupFinishSchema = ceremonySchema.extend({
  passkeyName: z.string().max(64).default(""),
});
const passkeyFinishSchema = ceremonySchema.extend({
  name: z.string().max(64).default(""),
});
const signingKeyFormSchema = z.object({
  app: appNameSchema,
  publicKey: z.string().trim().max(120),
});

/** A field of a posted form; Hono keeps the parsed body for the next reader. */
async function formField(c: Context, name: string): Promise<unknown> {
  const fields: Record<string, unknown> = await c.req.parseBody();
  return fields[name];
}

function document(content: Child) {
  return html`<!DOCTYPE html>${content}`;
}

/**
 * The admin's web interface: server-rendered pages in French, a small script
 * for the WebAuthn ceremonies, and the operations on the gateway through its
 * internal API. Every response carries a strict CSP; every change must come
 * from the admin's origin with the session's CSRF token; sensitive changes
 * need a passkey check younger than 15 minutes (ADR 0016).
 */
export function createAdminApp(
  dependencies: AdminAppDependencies,
): Hono<AdminEnv> {
  const { auth, auditLog, gateway, origin } = dependencies;
  const now = dependencies.now ?? Date.now;
  const secure = origin.startsWith("https:");
  // Over https, `__Host-metered-session`: no Domain, path `/`, Secure.
  // Plain http is only allowed on localhost, for development.
  const cookieName = "metered-session";
  const cookiePrefix = secure ? ({ prefix: "host" } as const) : {};
  const limiter = createRateLimiter({
    limit: dependencies.authRequestsPerMinute ?? 20,
    windowMs: 60_000,
    now,
  });
  const app = new Hono<AdminEnv>();
  // New app keys on their way to the page that shows them once.
  const keyFlash = createKeyFlash({ now });

  function setSessionCookie(c: Context<AdminEnv>, token: string) {
    setCookie(c, cookieName, token, {
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Strict",
      maxAge: SESSION_MAX_AGE_SECONDS,
      ...cookiePrefix,
    });
  }

  function clearSessionCookie(c: Context<AdminEnv>) {
    deleteCookie(c, cookieName, { path: "/", secure, ...cookiePrefix });
  }

  /**
   * Every client with its balance and standing, for the sidebar and the
   * palette; `keys`: the gateway's, as read for this request.
   */
  function sidebarClients(keys: GatewayKeys): SidebarClient[] {
    const at = new Date(now()).toISOString();
    return dependencies.billing.clients.list().map((client) => {
      const input = readinessInputOf(dependencies.billing, client, keys, at);
      return {
        id: client.id,
        name: client.name,
        balanceHundredths: input.balanceHundredths,
        standing: clientStanding(input),
      };
    });
  }

  /** A page's session: the request's session and the gateway's keys. */
  function pageSession(c: Context<AdminEnv>, session: Session): PageSession {
    return {
      // Masked anew for each page (BREACH): see `csrf.ts`.
      csrfToken: maskCsrfToken(session.csrfToken),
      recent: auth.isRecent(session),
      verifiedWith: session.verifiedWith,
      clients: sidebarClients(c.get("gatewayKeys") ?? null),
    };
  }

  function signedInSession(c: Context<AdminEnv>): Session {
    const session = c.get("session");
    if (session === null) throw new Error("route outside the signed-in area");
    return session;
  }

  const wantsJson = (c: Context<AdminEnv>) =>
    (c.req.header("content-type") ?? "").includes("application/json");

  // Security headers on every response.
  app.use(async (c, next) => {
    await next();
    const headers = c.res.headers;
    headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
    headers.set("x-content-type-options", "nosniff");
    headers.set("x-frame-options", "DENY");
    // `same-origin`, not `no-referrer`: with the latter, browsers send
    // `Origin: null` on the admin's own form posts.
    headers.set("referrer-policy", "same-origin");
    headers.set("cross-origin-opener-policy", "same-origin");
    headers.set("cross-origin-resource-policy", "same-origin");
    headers.set(
      "permissions-policy",
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-create=(self), publickey-credentials-get=(self)",
    );
    if (secure) {
      headers.set("strict-transport-security", "max-age=31536000");
    }
    if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  });

  app.use(
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => c.text("Requête trop grande.", 413),
    }),
  );

  app.use(compressAnswers);

  // Reads the database: an admin that cannot is not healthy. It throws then,
  // and the error is logged as any other.
  app.get("/healthz", (c) => {
    auth.hasOperator();
    return c.text("ok");
  });
  // Browsers ask for it on their own: the admin has no icon, and says so
  // without rendering a page.
  app.get("/favicon.ico", (c) =>
    c.body(null, 404, { "cache-control": "public, max-age=86400" }),
  );
  app.get("/static/:name", (c) => {
    const asset = staticAsset(c.req.path, c.req.header("accept-encoding"));
    return asset ?? c.notFound();
  });

  // Every change comes from the admin's own pages.
  app.use(async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const requestOrigin = c.req.header("origin");
      const sameOrigin =
        requestOrigin === undefined || requestOrigin === "null"
          ? c.req.header("sec-fetch-site") === "same-origin"
          : requestOrigin === origin;
      if (!sameOrigin) return c.text("Requête refusée.", 403);
    }
    await next();
  });

  app.use(async (c, next) => {
    const token = secure
      ? getCookie(c, cookieName, "host")
      : getCookie(c, cookieName);
    c.set("token", token);
    c.set("session", auth.session(token));
    await next();
  });

  /**
   * Who the limit counts: behind `tailscale serve`, every request comes from
   * the same address, and the private network names the user in
   * `Tailscale-User-Login`; without it, the connection's address.
   */
  function rateLimitKey(c: Context<AdminEnv>): string {
    const login = c.req.header("tailscale-user-login");
    if (login !== undefined && login !== "") return `user:${login}`;
    const server = c.env as
      | { requestIP?: (request: Request) => { address: string } | null }
      | undefined;
    return `address:${server?.requestIP?.(c.req.raw)?.address ?? "local"}`;
  }

  const rateLimited: MiddlewareHandler<AdminEnv> = async (c, next) => {
    const decision = limiter.take(rateLimitKey(c));
    if (!decision.allowed) {
      if (decision.first) auditLog.append("anonymous", "auth.rate_limited", {});
      return wantsJson(c)
        ? c.json({ error: "rate_limited" }, 429)
        : c.text("Trop de tentatives. Réessayez dans une minute.", 429);
    }
    await next();
  };

  /** A signed-in session, and the CSRF token on every change. */
  const signedIn: MiddlewareHandler<AdminEnv> = async (c, next) => {
    const session = c.get("session");
    if (session === null) {
      if (c.req.method === "GET") {
        return c.redirect(auth.hasOperator() ? "/sign-in" : "/setup", 303);
      }
      return wantsJson(c)
        ? c.json({ error: "signed_out" }, 401)
        : c.redirect("/sign-in", 303);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const presented = wantsJson(c)
        ? c.req.header("x-csrf-token")
        : await formField(c, "csrf");
      if (!isMaskedCsrfToken(presented, session.csrfToken)) {
        return c.text("Requête refusée.", 403);
      }
    }
    await next();
  };

  /** A change that needs a recent passkey check; otherwise, go get one. */
  function recentCheckRedirect(
    c: Context<AdminEnv>,
    session: Session,
    next: string,
  ): Response | null {
    if (auth.isRecent(session)) return null;
    return c.redirect(`/reauth?next=${encodeURIComponent(next)}`, 303);
  }

  // First run.
  app.get("/setup", (c) => {
    if (auth.hasOperator()) return c.redirect("/sign-in", 303);
    return c.html(document(<SetupView />));
  });
  app.post("/setup/options", rateLimited, async (c) => {
    const body = setupStartSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    const start = body.success
      ? await auth.startSetup(body.data.setupToken)
      : null;
    if (start === null) return c.json({ error: "refused" }, 400);
    return c.json(start);
  });
  app.post("/setup/verify", rateLimited, async (c) => {
    const body = setupFinishSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    const done = body.success
      ? await auth.finishSetup(
          body.data.ceremonyId,
          body.data.response,
          body.data.passkeyName,
        )
      : null;
    if (done === null) return c.json({ error: "refused" }, 400);
    setSessionCookie(c, done.token);
    return c.json({ recoveryCodes: done.recoveryCodes, redirect: "/" });
  });

  // Sign-in.
  app.get("/sign-in", (c) => {
    if (!auth.hasOperator()) return c.redirect("/setup", 303);
    if (c.get("session") !== null) return c.redirect("/", 303);
    const notice: Notice | null =
      c.req.query("signed-out") === undefined
        ? null
        : { kind: "info", text: "Vous êtes déconnecté." };
    return c.html(document(<SignInView notice={notice} />));
  });
  app.post("/sign-in/options", rateLimited, async (c) =>
    c.json(await auth.startSignIn()),
  );
  app.post("/sign-in/verify", rateLimited, async (c) => {
    const body = ceremonySchema.safeParse(await c.req.json().catch(() => null));
    const signed = body.success
      ? await auth.finishSignIn(
          body.data.ceremonyId,
          body.data.response,
          c.get("token"),
        )
      : null;
    if (signed === null) return c.json({ error: "refused" }, 400);
    setSessionCookie(c, signed.token);
    return c.json({ redirect: "/" });
  });
  app.post("/sign-in/recovery-code", rateLimited, async (c) => {
    const code = await formField(c, "code");
    const signed =
      typeof code === "string" && code.length <= 64
        ? auth.signInWithRecoveryCode(code)
        : null;
    if (signed === null) {
      const notice: Notice = {
        kind: "error",
        text: "Ce code n'est pas valable.",
      };
      return c.html(document(<SignInView notice={notice} />), 400);
    }
    setSessionCookie(c, signed.token);
    return c.redirect("/security?recovered=1", 303);
  });

  // Everything below needs a session.
  for (const path of [
    "/",
    "/usage",
    "/usage/*",
    "/clients",
    "/clients/*",
    "/client-states/*",
    "/settings",
    "/settings/*",
    "/keys",
    "/keys/*",
    "/prices",
    "/prices/*",
    "/audit",
    "/attention/*",
    "/palette",
    "/security",
    "/security/*",
    "/reauth",
    "/reauth/*",
    "/sign-out",
  ]) {
    app.use(path, signedIn);
  }

  // A page's sidebar names each client's standing, which needs the keys the
  // gateway holds: read once per page, null when it cannot be read.
  app.use(async (c, next) => {
    const path = c.req.path;
    if (
      c.req.method === "GET" &&
      c.get("session") !== null &&
      path !== "/palette" &&
      !path.startsWith("/static/") &&
      !path.endsWith("/export")
    ) {
      c.set("gatewayKeys", await readGatewayKeys(gateway));
    }
    await next();
  });

  app.post("/sign-out", (c) => {
    auth.signOut(c.get("token"));
    clearSessionCookie(c);
    return c.redirect("/sign-in?signed-out=1", 303);
  });

  app.get("/reauth", (c) => {
    const next = c.req.query("next") ?? "/";
    return c.html(
      document(
        <ReauthView
          session={pageSession(c, signedInSession(c))}
          next={NEXT_PAGE.test(next) ? next : "/"}
        />,
      ),
    );
  });
  app.post("/reauth/options", rateLimited, async (c) =>
    c.json(await auth.startReauth(signedInSession(c))),
  );
  app.post("/reauth/verify", rateLimited, async (c) => {
    const body = ceremonySchema.safeParse(await c.req.json().catch(() => null));
    const renewed = body.success
      ? await auth.finishReauth(
          signedInSession(c),
          body.data.ceremonyId,
          body.data.response,
        )
      : null;
    if (renewed === null) return c.json({ error: "refused" }, 400);
    setSessionCookie(c, renewed.token);
    return c.json({ ok: true });
  });

  function monthParam(c: Context<AdminEnv>): string {
    const parsed = monthSchema.safeParse(c.req.query("month"));
    return parsed.success ? parsed.data : monthOf(now());
  }

  app.get("/", async (c) => {
    const month = monthParam(c);
    const { clients, ledger } = dependencies.billing;
    const [months, usage, priceList, keys] = await Promise.all([
      gateway.usageMonths(),
      gateway.monthUsage(month),
      gateway.priceList(),
      gateway.appKeys(),
    ]);
    const trend = monthsUpTo(month, 6).map((m) => ({
      month: m,
      margin: operatorMonthMargin({
        month: m,
        costMicroUsd: months.find((u) => u.month === m)?.costMicroUsd ?? 0,
        debited: ledger.monthTotals(m),
        exchangeRateAt: (at) => clients.exchangeRateAt(at),
        nowMs: now(),
      }),
    }));
    return c.html(
      document(
        <OverviewView
          session={pageSession(c, signedInSession(c))}
          month={month}
          months={months.map((m) => m.month)}
          usage={usage}
          priceList={priceList}
          trend={trend}
          unpaid={ledger.unpaidInvoices()}
          waiting={ledger.waitingDebits()}
          reportConflicts={ledger.reportConflicts().length}
          keys={keys}
          attachedApps={
            new Set(clients.list().flatMap((client) => client.apps))
          }
          acknowledgedCalls={(topic) =>
            dependencies.acknowledgements.acknowledgedCalls(topic)
          }
          priceCheck={dependencies.prices.lastCheck()}
          openDrafts={
            dependencies.prices
              .drafts()
              .filter(
                (draft) =>
                  draft.status === "draft" &&
                  draft.baseVersion === priceList.version,
              ).length
          }
          today={dayIn(now())}
          exchangeRate={{
            feed: dependencies.billing.exchangeRates.status(),
            inForceMicroEurPerUsd: clients.exchangeRateAt(
              new Date(now()).toISOString(),
            ),
          }}
        />,
      ),
    );
  });

  app.post("/attention/acknowledge", async (c) => {
    const parsed = z
      .object({
        topic: z.string().regex(ACKNOWLEDGEMENT_TOPIC),
        calls: z.coerce.number().int().nonnegative().max(1_000_000_000),
      })
      .safeParse(await c.req.parseBody());
    if (!parsed.success) return c.redirect("/", 303);
    dependencies.acknowledgements.acknowledge(
      parsed.data.topic,
      parsed.data.calls,
    );
    return c.redirect(`/?month=${parsed.data.topic.slice(-7)}`, 303);
  });

  app.get("/usage", async (c) => {
    const month = monthParam(c);
    const refQuery = c.req.query("ref")?.trim();
    const ref = refQuery === undefined || refQuery === "" ? null : refQuery;
    const refValid = ref === null || refSearchSchema.safeParse(ref).success;
    const [months, usage, days, copies] = await Promise.all([
      gateway.usageMonths(),
      gateway.monthUsage(month),
      gateway.usageDays(month),
      ref !== null && refValid
        ? gateway.copyUsage({ ref })
        : refValid
          ? gateway.copyUsage({ month })
          : Promise.resolve({ copies: [], truncated: false }),
    ]);
    return c.html(
      document(
        <UsageView
          session={pageSession(c, signedInSession(c))}
          month={month}
          months={months}
          usage={usage}
          days={days}
          copies={copies}
          ref={ref}
          refError={!refValid}
          appClients={appClients()}
          copyDebit={(app, copyRef) =>
            dependencies.billing.ledger.debitOfCopy(app, copyRef)
          }
        />,
      ),
    );
  });

  /** The client of each app that has one. */
  function appClients(): Map<string, AppClient> {
    return new Map(
      dependencies.billing.clients
        .list()
        .flatMap((client) =>
          client.apps.map((app): [string, AppClient] => [
            app,
            { id: client.id, name: client.name },
          ]),
        ),
    );
  }

  app.get("/palette", async (c) => {
    const query = (c.req.query("q") ?? "").slice(0, 64);
    return c.json({
      items: await paletteItems(query, {
        clients: sidebarClients(null),
        gateway,
      }),
    });
  });

  app.get("/usage/export", async (c) => {
    const month = monthParam(c);
    const summary = await gateway.usageSummary(month);
    auditLog.append("operator", "usage.exported", { month });
    return c.body(summary, 200, {
      "content-type": "text/tab-separated-values; charset=utf-8",
      "content-disposition": `attachment; filename="usage-${month}.tsv"`,
    });
  });

  function keysNotice(c: Context<AdminEnv>): Notice | null {
    const revoked = c.req.query("revoked");
    if (revoked !== undefined && /^\d+$/.test(revoked)) {
      return { kind: "success", text: `Clé n° ${revoked} révoquée.` };
    }
    if (c.req.query("missing") !== undefined) {
      return { kind: "error", text: "Aucune clé active ne porte ce numéro." };
    }
    const limitsSet = c.req.query("limits-set");
    if (limitsSet !== undefined && /^\d+$/.test(limitsSet)) {
      return {
        kind: "success",
        text: `Limites de la clé n° ${limitsSet} appliquées.`,
      };
    }
    const added = c.req.query("signing-key-added");
    if (added !== undefined && /^\d+$/.test(added)) {
      return {
        kind: "success",
        text: `Clé de signature n° ${added} enregistrée.`,
      };
    }
    const revokedSigning = c.req.query("signing-key-revoked");
    if (revokedSigning !== undefined && /^\d+$/.test(revokedSigning)) {
      return {
        kind: "success",
        text: `Clé de signature n° ${revokedSigning} révoquée.`,
      };
    }
    if (c.req.query("invalid-signing-key") !== undefined) {
      return {
        kind: "error",
        text: "Il faut un nom d'app et une clé publique Ed25519 (base64url).",
      };
    }
    return null;
  }

  /** The apps overview, with every key below it. */
  async function keysPage(
    c: Context<AdminEnv>,
    notice: Notice | null,
    status: 200 | 400 = 200,
  ) {
    const month = monthOf(now());
    const [previousMonth = month] = monthsUpTo(month, 2);
    const [keys, signingKeys, copies, previousCopies, usage] =
      await Promise.all([
        gateway.appKeys(),
        gateway.appSigningKeys(),
        gateway.copyUsage({ month }),
        gateway.copyUsage({ month: previousMonth }),
        gateway.monthUsage(month),
      ]);
    // The last call of each app among the copies listed of this month and
    // the one before: the gateway lists the most recent copies of a month.
    const lastCalls = new Map<string, string>();
    for (const copy of [...copies.copies, ...previousCopies.copies]) {
      const last = lastCalls.get(copy.app);
      if (last === undefined || copy.lastCallAt > last) {
        lastCalls.set(copy.app, copy.lastCallAt);
      }
    }
    return c.html(
      document(
        <KeysView
          session={pageSession(c, signedInSession(c))}
          apps={appsOverview({
            clients: dependencies.billing.clients.list(),
            appKeys: keys,
            signingKeys,
            lastCalls,
          })}
          callsThisMonth={
            new Set(
              usage.rows.filter((row) => row.calls > 0).map((row) => row.app),
            )
          }
          keys={keys}
          signingKeys={signingKeys}
          newKeys={keyFlash.take(signedInSession(c).id, NO_CLIENT)}
          notice={notice}
        />,
      ),
      status,
    );
  }

  app.get("/keys", (c) => keysPage(c, keysNotice(c)));

  app.post("/keys/signing-keys", async (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/keys");
    if (redirect !== null) return redirect;
    const parsed = signingKeyFormSchema.safeParse(await c.req.parseBody());
    const added = parsed.success
      ? await gateway.addAppSigningKey(parsed.data.app, parsed.data.publicKey)
      : null;
    if (!parsed.success || added === null) {
      return c.redirect("/keys?invalid-signing-key=1", 303);
    }
    auditLog.append("operator", "app_signing_key.added", {
      signingKeyId: added.id,
      app: parsed.data.app,
    });
    return c.redirect(`/keys?signing-key-added=${added.id}`, 303);
  });

  app.post("/keys/signing-keys/:id/revoke", async (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/keys");
    if (redirect !== null) return redirect;
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || !(await gateway.revokeAppSigningKey(id))) {
      return c.redirect("/keys?missing=1", 303);
    }
    auditLog.append("operator", "app_signing_key.revoked", {
      signingKeyId: id,
    });
    return c.redirect(`/keys?signing-key-revoked=${id}`, 303);
  });

  app.post("/keys", async (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/keys");
    if (redirect !== null) return redirect;
    const app = appNameSchema.safeParse(await formField(c, "app"));
    if (!app.success) {
      return keysPage(
        c,
        {
          kind: "error",
          text: "Nom d'app : minuscules, chiffres et tirets.",
        },
        400,
      );
    }
    const created = await gateway.createAppKey(app.data);
    auditLog.append("operator", "app_key.created", {
      keyId: created.id,
      app: created.app,
    });
    // Post, redirect, get: shown once on the next page, never created twice.
    keyFlash.put(session.id, NO_CLIENT, created);
    return c.redirect("/keys?created=1", 303);
  });

  app.post("/keys/:id/revoke", async (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/keys");
    if (redirect !== null) return redirect;
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || !(await gateway.revokeAppKey(id))) {
      return c.redirect("/keys?missing=1", 303);
    }
    auditLog.append("operator", "app_key.revoked", { keyId: id });
    return c.redirect(`/keys?revoked=${id}`, 303);
  });

  /** The active key of the path, or null. */
  async function activeKeyOf(c: Context<AdminEnv>) {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id)) return null;
    const keys = await gateway.appKeys();
    return keys.find((key) => key.id === id && key.revokedAt === null) ?? null;
  }

  app.get("/keys/:id/limits", async (c) => {
    const listing = await activeKeyOf(c);
    if (listing === null || listing.limits === null) {
      return c.redirect("/keys?missing=1", 303);
    }
    return c.html(
      document(
        <KeyLimitsView
          session={pageSession(c, signedInSession(c))}
          listing={listing}
          fields={keyLimitsFieldsOf(listing.limits)}
          errors={[]}
        />,
      ),
    );
  });

  app.post("/keys/:id/limits", async (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(
      c,
      session,
      `/keys/${c.req.param("id")}/limits`,
    );
    if (redirect !== null) return redirect;
    const listing = await activeKeyOf(c);
    if (listing === null) return c.redirect("/keys?missing=1", 303);
    const form = parseKeyLimitsForm(await c.req.parseBody({ all: true }));
    if (form.limits === null) {
      return c.html(
        document(
          <KeyLimitsView
            session={pageSession(c, session)}
            listing={listing}
            fields={form.fields}
            errors={form.errors}
          />,
        ),
        400,
      );
    }
    if (!(await saveKeyLimits({ gateway, auditLog }, listing, form.limits))) {
      return c.redirect("/keys?missing=1", 303);
    }
    return c.redirect(`/keys?limits-set=${listing.id}`, 303);
  });

  app.get("/audit", (c) => {
    const before = Number(c.req.query("before"));
    return c.html(
      document(
        <AuditView
          session={pageSession(c, signedInSession(c))}
          entries={auditLog.entries({
            limit: 100,
            ...(Number.isSafeInteger(before) && before > 0 && { before }),
          })}
          chain={auditLog.verify()}
          head={auditLog.head()}
        />,
      ),
    );
  });

  function securityPage(c: Context<AdminEnv>, notice: Notice | null) {
    return c.html(
      document(
        <SecurityView
          session={pageSession(c, signedInSession(c))}
          passkeys={auth.passkeys()}
          recoveryCodesLeft={auth.recoveryCodesLeft()}
          notice={notice}
        />,
      ),
    );
  }

  app.get("/security", (c) => {
    const notices: Record<string, Notice> = {
      recovered: {
        kind: "info",
        text: "Connecté par un code de secours : ajoutez une passkey, retirez la perdue.",
      },
      added: { kind: "success", text: "Passkey ajoutée." },
      removed: {
        kind: "success",
        text: "Passkey retirée ; les autres sessions sont fermées.",
      },
      "not-removed": {
        kind: "error",
        text: "La dernière passkey ne peut pas être retirée.",
      },
    };
    const key = Object.keys(notices).find((name) => c.req.query(name));
    return securityPage(c, key === undefined ? null : (notices[key] ?? null));
  });

  app.post("/security/passkeys/options", rateLimited, async (c) => {
    const start = await auth.startAddPasskey(signedInSession(c));
    if (start === null) return c.json({ error: "recent_check_required" }, 403);
    return c.json(start);
  });
  app.post("/security/passkeys/verify", rateLimited, async (c) => {
    const body = passkeyFinishSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    const added =
      body.success &&
      (await auth.finishAddPasskey(
        signedInSession(c),
        body.data.ceremonyId,
        body.data.response,
        body.data.name,
      ));
    if (!added) return c.json({ error: "refused" }, 400);
    return c.json({ redirect: "/security?added=1" });
  });

  app.post("/security/passkeys/:id/remove", (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/security");
    if (redirect !== null) return redirect;
    const removed = auth.removePasskey(session, Number(c.req.param("id")));
    return c.redirect(
      removed ? "/security?removed=1" : "/security?not-removed=1",
      303,
    );
  });

  app.post("/security/recovery-codes", (c) => {
    const session = signedInSession(c);
    const redirect = recentCheckRedirect(c, session, "/security");
    if (redirect !== null) return redirect;
    const codes = auth.regenerateRecoveryCodes(session);
    if (codes === null) return c.redirect("/reauth?next=/security", 303);
    return c.html(
      document(
        <RecoveryCodesView session={pageSession(c, session)} codes={codes} />,
      ),
    );
  });

  const routeTools = {
    render: (
      c: Context<AdminEnv>,
      content: Child,
      status: 200 | 400 | 404 = 200,
    ) => c.html(document(content), status),
    pageSession: (c: Context<AdminEnv>) => pageSession(c, signedInSession(c)),
    recentCheckRedirect: (c: Context<AdminEnv>, next: string) =>
      recentCheckRedirect(c, signedInSession(c), next),
    now,
  };
  addBillingRoutes(
    app,
    {
      billing: dependencies.billing,
      gateway,
      auditLog,
      operatorSettings: dependencies.operatorSettings,
    },
    routeTools,
  );
  addClientAppRoutes(
    app,
    {
      clients: dependencies.billing.clients,
      gateway,
      auditLog,
      syncSoon: dependencies.billing.syncSoon,
      keyFlash,
    },
    routeTools,
  );
  addPriceRoutes(app, { prices: dependencies.prices, gateway }, routeTools);

  app.notFound((c) => {
    // Unset on the paths answered before the session is read: /static/.
    const session = c.get("session") ?? null;
    const content = <p>Cette page n'existe pas.</p>;
    return c.html(
      document(
        session === null ? (
          <BarePage title="Page introuvable">{content}</BarePage>
        ) : (
          <Page
            title="Page introuvable"
            screen={null}
            session={pageSession(c, session)}
          >
            {content}
          </Page>
        ),
      ),
      404,
    );
  });

  app.onError((error, c) => {
    const unavailable = error instanceof GatewayUnavailableError;
    dependencies.log?.(
      unavailable
        ? { level: "error", msg: "gateway unavailable", reason: error.message }
        : { level: "error", msg: "request failed", reason: error.name },
    );
    const title = unavailable ? "Passerelle injoignable" : "Erreur";
    const content = (
      <p class="notice notice-error">
        {unavailable
          ? "Passerelle injoignable : vérifiez qu'elle tourne (voir le runbook), puis rechargez la page."
          : "Une erreur est survenue. Rechargez la page."}
      </p>
    );
    const session = c.get("session") ?? null;
    if (wantsJson(c)) return c.json({ error: "unavailable" }, 503);
    return c.html(
      document(
        session === null ? (
          <BarePage title={title}>{content}</BarePage>
        ) : (
          <Page title={title} screen={null} session={pageSession(c, session)}>
            {content}
          </Page>
        ),
      ),
      unavailable ? 503 : 500,
    );
  });

  return app;
}

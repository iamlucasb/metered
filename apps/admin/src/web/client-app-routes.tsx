/** @jsxImportSource hono/jsx */
import { appNameSchema, type NewAppKey } from "@iamlucasb/metered-protocol";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AuditLog } from "../audit-log";
import type { ClientRecord, Clients } from "../billing/clients";
import type { GatewayClient } from "../gateway-client";
import type { AdminEnv } from "./admin-env";
import { type BillingRouteTools, readGatewayKeys } from "./billing-routes";
import {
  APP_ENVIRONMENTS,
  type AppEnvironment,
  ClientAppsView,
  ClientKeyLimitsView,
  clientTabPath,
} from "./client-views";
import type { KeyFlash } from "./key-flash";
import {
  keyLimitsFieldsOf,
  parseKeyLimitsForm,
  saveKeyLimits,
} from "./key-limits-form";
import type { Notice } from "./layout";

// The « Apps » tab of a client's page: its apps and their keys in one place
// (ADR 0014, ADR 0024). An app's name is typed once, when it is added; every
// key action names the app by the path, checks it belongs to the client,
// needs a recent passkey check and goes to the audit log.

const NOTICES: Record<string, Notice> = {
  "apps-added": {
    kind: "success",
    text: "Apps ajoutées : copiez leurs clés d'app ci-dessous.",
  },
  "signing-key-unticked": {
    kind: "error",
    text: "Clé de signature d'un environnement non coché : rien n'a changé.",
  },
  "app-detached": { kind: "success", text: "App détachée." },
  "app-taken": {
    kind: "error",
    text: "App d'un autre client : détachez-la d'abord.",
  },
  "invalid-app": {
    kind: "error",
    text: "Nom d'app : minuscules, chiffres et tirets ; cochez prod ou preprod.",
  },
  "app-key-created": { kind: "success", text: "Clé d'app créée." },
  "app-key-revoked": { kind: "success", text: "Clé d'app révoquée." },
  "signing-key-added": {
    kind: "success",
    text: "Clé de signature enregistrée.",
  },
  "signing-key-revoked": {
    kind: "success",
    text: "Clé de signature révoquée.",
  },
  "invalid-signing-key": {
    kind: "error",
    text: "Clé de signature refusée : il faut la clé publique Ed25519 de l'app (base64url).",
  },
  "key-missing": {
    kind: "error",
    text: "Aucune clé active de ce client ne porte ce numéro.",
  },
  "limits-set": {
    kind: "success",
    text: "Limites appliquées.",
  },
};

const appFormSchema = z.object({ app: appNameSchema });

/**
 * « Ajouter une app »: a base name, the environments ticked (each its own
 * app, `<name>-prod`), and a signing key for any of them, now or later.
 */
const signingKeyField = z.string().trim().max(120).optional().default("");
const newAppsFormSchema = z
  .object({
    name: z.string().trim().max(63),
    environments: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .transform((value) => (typeof value === "string" ? [value] : value))
      .pipe(z.array(z.enum(APP_ENVIRONMENTS)).min(1)),
    "signingKey.prod": signingKeyField,
    "signingKey.preprod": signingKeyField,
  })
  .transform((form, ctx) => {
    const signingKeyOf = (environment: AppEnvironment) =>
      form[`signingKey.${environment}`];
    const ticked = APP_ENVIRONMENTS.filter((environment) =>
      form.environments.includes(environment),
    );
    const apps = ticked.map((environment) => ({
      app: appNameSchema.safeParse(`${form.name}-${environment}`),
      signingKey: signingKeyOf(environment),
    }));
    const names = apps.flatMap(({ app }) => (app.success ? [app.data] : []));
    if (names.length !== apps.length) {
      ctx.addIssue({ code: "custom", message: "not an app name" });
      return z.NEVER;
    }
    return {
      apps: apps.map(({ signingKey }, index) => ({
        app: names[index] as string,
        signingKey,
      })),
      /** A signing key typed for an environment not ticked. */
      unticked: APP_ENVIRONMENTS.some(
        (environment) =>
          !ticked.includes(environment) && signingKeyOf(environment) !== "",
      ),
    };
  });

/** The base name of an app made for an environment; null for another name. */
function baseNameOf(app: string): string | null {
  const environment = APP_ENVIRONMENTS.find((env) => app.endsWith(`-${env}`));
  return environment === undefined
    ? null
    : app.slice(0, -(environment.length + 1));
}
const signingKeyFormSchema = z.object({
  publicKey: z.string().trim().min(1).max(120),
});

export function addClientAppRoutes(
  routes: Hono<AdminEnv>,
  dependencies: {
    readonly clients: Clients;
    readonly gateway: GatewayClient;
    readonly auditLog: AuditLog;
    /** Asks for a sync with the gateway soon: the client's apps changed. */
    readonly syncSoon: () => void;
    /** New app keys on their way to the tab that shows them once. */
    readonly keyFlash: KeyFlash;
  },
  tools: BillingRouteTools,
): void {
  const { clients, gateway, auditLog, keyFlash } = dependencies;

  /** The session's id: the flash of a new key is the session's. */
  const sessionIdOf = (c: Context<AdminEnv>) => c.get("session")?.id ?? 0;

  function clientOf(c: Context): ClientRecord | null {
    const id = Number(c.req.param("id"));
    return Number.isSafeInteger(id) ? clients.get(id) : null;
  }

  const notFound = (c: Context<AdminEnv>) =>
    tools.render(c, <p>Ce client n'existe pas.</p>, 404);

  /**
   * A change on the client's apps: the client of the path, a recent passkey
   * check, then `change`, which names the notice the tab shows after it, or
   * answers itself.
   */
  function appChange(
    path: string,
    change: (
      c: Context<AdminEnv>,
      client: ClientRecord,
    ) => Promise<string | Response>,
  ) {
    routes.post(path, async (c) => {
      const client = clientOf(c);
      if (client === null) return notFound(c);
      const back = clientTabPath(client.id, "apps");
      const redirect = tools.recentCheckRedirect(c, back);
      if (redirect !== null) return redirect;
      const outcome = await change(c, client);
      if (typeof outcome !== "string") return outcome;
      return c.redirect(`${back}?${outcome}`, 303);
    });
  }

  /** The app of the path, when it is one of the client's; else null. */
  function appOf(c: Context, client: ClientRecord): string | null {
    const app = c.req.param("app");
    return app !== undefined && client.apps.includes(app) ? app : null;
  }

  /** The key id of the path; 0, which no key has, when it is not one. */
  const keyIdOf = (c: Context) => {
    const id = Number(c.req.param("keyId"));
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  };

  routes.get("/clients/:id/apps", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const read = c.get("gatewayKeys");
    const keys = read === undefined ? await readGatewayKeys(gateway) : read;
    const code = c.req.query("ok") ?? c.req.query("error");
    return tools.render(
      c,
      <ClientAppsView
        session={tools.pageSession(c)}
        client={client}
        apps={
          keys === null
            ? null
            : client.apps.map((app) => ({
                app,
                appKeys: keys.appKeys.filter((key) => key.app === app),
                signingKeys: keys.signingKeys.filter((key) => key.app === app),
              }))
        }
        freeApps={
          keys === null
            ? []
            : [
                ...new Set(
                  keys.appKeys
                    .filter(
                      (key) =>
                        key.revokedAt === null &&
                        clients.clientOfApp(key.app) === null,
                    )
                    .flatMap((key) => baseNameOf(key.app) ?? []),
                ),
              ].sort()
        }
        newKeys={keyFlash.take(sessionIdOf(c), client.id)}
        notice={code === undefined ? null : (NOTICES[code] ?? null)}
      />,
    );
  });

  // « Ajouter une app » does it all: each app attached, an app key for each
  // that has none (a free app's key is kept), its signing key when pasted;
  // the new keys shown once in the tab. Nothing changes when an app is
  // another client's; a signing key the gateway refuses leaves the rest made.
  appChange("/clients/:id/apps", async (c, client) => {
    const parsed = newAppsFormSchema.safeParse(
      await c.req.parseBody({ all: true }),
    );
    if (!parsed.success) return "error=invalid-app";
    if (parsed.data.unticked) return "error=signing-key-unticked";
    const { apps } = parsed.data;
    if (
      apps.some(({ app }) => {
        const owner = clients.clientOfApp(app);
        return owner !== null && owner !== client.id;
      })
    ) {
      return "error=app-taken";
    }
    for (const { app } of apps) {
      if (clients.clientOfApp(app) === null) clients.attachApp(client.id, app);
    }
    dependencies.syncSoon();
    const keyed = new Set(
      (await gateway.appKeys())
        .filter((key) => key.revokedAt === null)
        .map((key) => key.app),
    );
    const created: NewAppKey[] = [];
    for (const { app } of apps) {
      if (keyed.has(app)) continue;
      const key = await gateway.createAppKey(app);
      auditLog.append("operator", "app_key.created", {
        keyId: key.id,
        app: key.app,
      });
      created.push(key);
    }
    // Post, redirect, get: the tab shows them once; a reload creates nothing.
    keyFlash.put(sessionIdOf(c), client.id, created);
    let refused = false;
    for (const { app, signingKey } of apps) {
      if (signingKey === "") continue;
      const added = await gateway.addAppSigningKey(app, signingKey);
      if (added === null) {
        refused = true;
        continue;
      }
      auditLog.append("operator", "app_signing_key.added", {
        signingKeyId: added.id,
        app,
      });
    }
    return refused ? "error=invalid-signing-key" : "ok=apps-added";
  });

  appChange("/clients/:id/apps/detach", async (c, client) => {
    const parsed = appFormSchema.safeParse(await c.req.parseBody());
    if (parsed.success) clients.detachApp(client.id, parsed.data.app);
    dependencies.syncSoon();
    return "ok=app-detached";
  });

  appChange("/clients/:id/apps/:app/app-keys", async (c, client) => {
    const app = appOf(c, client);
    if (app === null) return "error=invalid-app";
    const created = await gateway.createAppKey(app);
    auditLog.append("operator", "app_key.created", {
      keyId: created.id,
      app: created.app,
    });
    // Post, redirect, get: the tab shows it once; a reload creates nothing.
    keyFlash.put(sessionIdOf(c), client.id, [created]);
    return "ok=app-key-created";
  });

  appChange("/clients/:id/apps/:app/signing-keys", async (c, client) => {
    const app = appOf(c, client);
    if (app === null) return "error=invalid-app";
    const parsed = signingKeyFormSchema.safeParse(await c.req.parseBody());
    const added = parsed.success
      ? await gateway.addAppSigningKey(app, parsed.data.publicKey)
      : null;
    if (added === null) return "error=invalid-signing-key";
    auditLog.append("operator", "app_signing_key.added", {
      signingKeyId: added.id,
      app,
    });
    return "ok=signing-key-added";
  });

  appChange("/clients/:id/app-keys/:keyId/revoke", async (c, client) => {
    const id = keyIdOf(c);
    const key = (await gateway.appKeys()).find(
      (k) => k.id === id && k.revokedAt === null && client.apps.includes(k.app),
    );
    if (key === undefined || !(await gateway.revokeAppKey(id))) {
      return "error=key-missing";
    }
    auditLog.append("operator", "app_key.revoked", { keyId: id });
    return "ok=app-key-revoked";
  });

  appChange("/clients/:id/signing-keys/:keyId/revoke", async (c, client) => {
    const id = keyIdOf(c);
    const key = (await gateway.appSigningKeys()).find(
      (k) => k.id === id && k.revokedAt === null && client.apps.includes(k.app),
    );
    if (key === undefined || !(await gateway.revokeAppSigningKey(id))) {
      return "error=key-missing";
    }
    auditLog.append("operator", "app_signing_key.revoked", {
      signingKeyId: id,
    });
    return "ok=signing-key-revoked";
  });

  /** The active key of the path, when its app is one of the client's. */
  async function clientKeyOf(c: Context, client: ClientRecord) {
    const id = keyIdOf(c);
    const keys = await gateway.appKeys();
    return (
      keys.find(
        (key) =>
          key.id === id &&
          key.revokedAt === null &&
          key.limits !== null &&
          client.apps.includes(key.app),
      ) ?? null
    );
  }

  routes.get("/clients/:id/app-keys/:keyId/limits", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const listing = await clientKeyOf(c, client);
    if (listing?.limits == null) {
      return c.redirect(
        `${clientTabPath(client.id, "apps")}?error=key-missing`,
        303,
      );
    }
    return tools.render(
      c,
      <ClientKeyLimitsView
        session={tools.pageSession(c)}
        client={client}
        listing={listing}
        fields={keyLimitsFieldsOf(listing.limits)}
        errors={[]}
      />,
    );
  });

  routes.post("/clients/:id/app-keys/:keyId/limits", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const back = clientTabPath(client.id, "apps");
    const redirect = tools.recentCheckRedirect(
      c,
      `/clients/${client.id}/app-keys/${keyIdOf(c)}/limits`,
    );
    if (redirect !== null) return redirect;
    const listing = await clientKeyOf(c, client);
    if (listing === null) return c.redirect(`${back}?error=key-missing`, 303);
    const form = parseKeyLimitsForm(await c.req.parseBody({ all: true }));
    if (form.limits === null) {
      return tools.render(
        c,
        <ClientKeyLimitsView
          session={tools.pageSession(c)}
          client={client}
          listing={listing}
          fields={form.fields}
          errors={form.errors}
        />,
        400,
      );
    }
    if (!(await saveKeyLimits({ gateway, auditLog }, listing, form.limits))) {
      return c.redirect(`${back}?error=key-missing`, 303);
    }
    return c.redirect(`${back}?ok=limits-set`, 303);
  });
}

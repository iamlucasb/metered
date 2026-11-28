/** @jsxImportSource hono/jsx */
import { readFileSync } from "node:fs";
import { monthSchema } from "@metered/protocol";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Child } from "hono/jsx";
import type { GatewayClient } from "../../gateway-client";
import {
  allClientSummaries,
  CURRENT_MONTH,
  clientBySlug,
  clientSummary,
  ledgerOf,
  PROTO_CLIENTS,
  PROTOTYPE_MONTHS,
  protoNewKey,
  statementOf,
} from "./prototype-data";
import type {
  AuditProps,
  ClientsProps,
  Frame,
  KeysProps,
  OverviewProps,
  PricesProps,
  SecurityProps,
  UsageProps,
  Variant,
  VariantKey,
} from "./prototype-frame";
import { variantA } from "./variant-a-sobre";
import { variantB, variantE } from "./variant-b-console";
import { variantC } from "./variant-c-finance";
import { variantD } from "./variant-d-cartes";
import { variantF } from "./variant-f-epuree";

// PROTOTYPE, throwaway (branch prototype/admin-styles, never merged).
// Question: « Quel style et quelle structure pour l'admin de metered ? »
// Plan: variants of every admin screen (A Sobre, B Console, C Finance,
// D Cartes; then, B having been chosen, E Console claire and F Console
// épurée), switchable via `?variant=` on the admin's own routes, with a
// floating bar and the arrow keys; the clients screens are prototype-only
// routes with stub data. On only with METERED_PROTOTYPE=1, never when
// NODE_ENV is production. Run: `bun run prototype`.

export const VARIANTS: Record<VariantKey, Variant> = {
  A: variantA,
  B: variantB,
  C: variantC,
  D: variantD,
  E: variantE,
  F: variantF,
};

export function prototypeEnabled(): boolean {
  return (
    process.env["METERED_PROTOTYPE"] === "1" &&
    process.env.NODE_ENV !== "production"
  );
}

const STUB_NOTICES: Record<string, string> = {
  remind:
    "Prototype : la relance n'est pas envoyée. Ici, l'admin montrerait le courriel prêt à partir, puis l'inscrirait au journal.",
  paid: "Prototype : rien n'est enregistré. Ici, la facture passerait à « payée » et le journal le noterait.",
  credit:
    "Prototype : aucun crédit ajouté. Ici, un formulaire demanderait le nombre de crédits, puis émettrait la facture.",
  adjust:
    "Prototype : aucun ajustement. Ici, un formulaire demanderait le nombre de crédits et un motif.",
  invoice:
    "Prototype : pas de PDF. Ici s'ouvrirait la facture telle que le client la reçoit.",
  statement:
    "Prototype : pas d'export. Ici partirait le relevé du mois, copie par copie (CSV ou PDF).",
  "add-passkey":
    "Prototype : aucune passkey enregistrée. Ici, le navigateur ouvrirait la fenêtre de création de passkey.",
  codes:
    "Prototype : aucun code renouvelé. Ici s'afficheraient dix nouveaux codes, une seule fois.",
  export: "Prototype : pas de fichier. Ici partirait l'export TSV du mois.",
  "new-client":
    "Prototype : aucun client créé. Ici, un formulaire demanderait le nom, les apps, le tarif et le prix du crédit.",
};

function variantOf(c: Context): Variant | null {
  if (!prototypeEnabled()) return null;
  const key = (c.req.query("variant") ?? "A").toUpperCase();
  return VARIANTS[key as VariantKey] ?? VARIANTS.A;
}

function frameOf(c: Context, variant: Variant, recent: boolean): Frame {
  const stub = c.req.query("stub");
  return {
    variant: variant.key,
    variantName: variant.name,
    url: new URL(c.req.url),
    recent,
    stubNotice: stub === undefined ? null : (STUB_NOTICES[stub] ?? null),
  };
}

type Input<P> = Omit<P, keyof Frame>;

export function prototypeOverview(
  c: Context,
  recent: boolean,
  input: Omit<Input<OverviewProps>, "clients">,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.overview({
    ...frameOf(c, variant, recent),
    ...input,
    clients: allClientSummaries(input.month),
  });
}

export function prototypeUsage(
  c: Context,
  recent: boolean,
  input: Omit<Input<UsageProps>, "clients">,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.usage({
    ...frameOf(c, variant, recent),
    ...input,
    clients: PROTO_CLIENTS,
  });
}

export function prototypeKeys(
  c: Context,
  recent: boolean,
  input: Pick<KeysProps, "keys">,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  const revoke = Number(c.req.query("revoke"));
  return variant.keys({
    ...frameOf(c, variant, recent),
    ...input,
    created: c.req.query("created") === "1" ? protoNewKey() : null,
    revoking:
      input.keys.find((key) => key.id === revoke && key.revokedAt === null) ??
      null,
    clients: PROTO_CLIENTS,
  });
}

export function prototypePrices(
  c: Context,
  recent: boolean,
  input: Input<PricesProps>,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.prices({ ...frameOf(c, variant, recent), ...input });
}

export function prototypeAudit(
  c: Context,
  recent: boolean,
  input: Input<AuditProps>,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.audit({ ...frameOf(c, variant, recent), ...input });
}

export function prototypeSecurity(
  c: Context,
  recent: boolean,
  input: Input<SecurityProps>,
): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.security({ ...frameOf(c, variant, recent), ...input });
}

export function prototypeSignIn(c: Context): Child | null {
  const variant = variantOf(c);
  if (variant === null) return null;
  return variant.signIn({
    ...frameOf(c, variant, false),
    recoveryOpen: c.req.query("recovery") === "1",
  });
}

const STATIC_TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
};

const STATIC_FILES = [
  "prototype.css",
  "prototype.js",
  "variant-a.css",
  "variant-b.css",
  "variant-c.css",
  "variant-d.css",
  "variant-e.css",
  "variant-f.css",
  "theme.js",
];

function monthOfQuery(c: Context): string {
  const parsed = monthSchema.safeParse(c.req.query("month"));
  return parsed.success ? parsed.data : CURRENT_MONTH;
}

/**
 * The prototype's own routes: its assets, and the clients screens that do
 * not exist in the admin yet (stub data, read-only).
 */
export function installPrototypeRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: prototype glue
  app: Hono<any>,
  options: {
    readonly signedIn: MiddlewareHandler;
    readonly gateway: GatewayClient;
    readonly recent: (c: Context) => boolean;
    readonly document: (content: Child) => unknown;
  },
): void {
  if (!prototypeEnabled()) return;
  app.get("/static/proto/:name", (c) => {
    const name = c.req.param("name");
    if (!STATIC_FILES.includes(name)) return c.notFound();
    const body = readFileSync(new URL(`./static/${name}`, import.meta.url));
    return c.body(body, 200, {
      "content-type": STATIC_TYPES[name.split(".").pop() ?? ""] ?? "text/plain",
      "cache-control": "no-cache",
    });
  });
  for (const path of ["/clients", "/clients/*"])
    app.use(path, options.signedIn);

  app.get("/clients", (c) => {
    const variant = variantOf(c) ?? VARIANTS.A;
    const month = monthOfQuery(c);
    const props: ClientsProps = {
      ...frameOf(c, variant, options.recent(c)),
      month,
      months: [...PROTOTYPE_MONTHS].reverse(),
      clients: allClientSummaries(month),
    };
    return c.html(options.document(variant.clients(props)) as string);
  });

  app.get("/clients/:slug", async (c) => {
    const variant = variantOf(c) ?? VARIANTS.A;
    const client = clientBySlug(c.req.param("slug"));
    if (client === undefined) return c.notFound();
    const month = monthOfQuery(c);
    const keys = await options.gateway.appKeys();
    return c.html(
      options.document(
        variant.client({
          ...frameOf(c, variant, options.recent(c)),
          month,
          months: [...PROTOTYPE_MONTHS].reverse(),
          summary: clientSummary(client, month),
          ledger: ledgerOf(client.slug),
          statement: statementOf(client, month),
          keys: keys.filter((key) =>
            client.apps.some((app) => app.app === key.app),
          ),
        }),
      ) as string,
    );
  });
}

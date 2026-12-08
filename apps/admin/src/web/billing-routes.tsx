/** @jsxImportSource hono/jsx */
import { randomBytes } from "node:crypto";
import type { MonthUsage } from "@iamlucasb/metered-protocol";
import type { Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { z } from "zod";
import type { AuditLog } from "../audit-log";
import { projectBalance } from "../billing/balance-projection";
import type { ClientStates } from "../billing/client-states";
import type {
  ClientInput,
  ClientPrice,
  ClientRecord,
  Clients,
} from "../billing/clients";
import {
  creditsOfAmount,
  type DebitPricing,
  debitOf,
  eurosOfCredits,
  eurosOfUsd,
} from "../billing/credit-math";
import type { ExchangeRateFeed } from "../billing/exchange-rate-feed";
import type { Ledger } from "../billing/ledger";
import { monthMargin } from "../billing/margin";
import {
  type ClientReadinessInput,
  clientReadiness,
  clientStanding,
  type GatewayKeys,
  readinessInputOf,
} from "../billing/readiness";
import type { Reminders } from "../billing/reminders";
import { type GatewayClient, GatewayUnavailableError } from "../gateway-client";
import type { OperatorSettings } from "../operator-settings";
import type { AdminEnv } from "./admin-env";
import {
  ClientsView,
  type Confirmation,
  type NewClientFields,
  SettingsView,
} from "./billing-views";
import {
  ClientBillingView,
  ClientOverviewView,
  ClientPriceHistoryView,
  type ClientSettingsFields,
  ClientSettingsView,
  type ClientTab,
  type CopyExample,
  clientSettingsFields,
  clientTabPath,
  LedgerView,
  StatementView,
} from "./client-views";
import {
  dayIn,
  formatCreditsOf,
  formatDateTime,
  formatEuros,
  formatShare,
  monthOf,
  parseDecimal,
} from "./format";
import type { Notice, PageSession } from "./layout";

/** The clients, their ledger and the reminders, as the admin's pages use them. */
export type Billing = {
  readonly clients: Clients;
  readonly ledger: Ledger;
  readonly reminders: Reminders;
  /** The clients' states on the gateway, and the restart above its versions. */
  readonly clientStates: Pick<ClientStates, "status" | "restartAboveGateway">;
  /** The daily ECB rate and the operator's own (ADR 0036). */
  readonly exchangeRates: ExchangeRateFeed;
  /** Asks for a read of the ECB's rate soon, after switching to automatic. */
  readonly updateExchangeRateSoon: () => void;
  /** The lowest blocking threshold a client may be given, in hundredths. */
  readonly thresholdFloorHundredths: number;
  /** Asks for a sync with the gateway soon, after a change of balances. */
  readonly syncSoon: () => void;
};

/** What the billing routes borrow from the admin app. */
export type BillingRouteTools = {
  render(
    c: Context<AdminEnv>,
    content: Child,
    status?: 200 | 400 | 404,
  ): Response | Promise<Response>;
  pageSession(c: Context<AdminEnv>): PageSession;
  /** A redirect to the passkey check when the last one is not recent. */
  recentCheckRedirect(c: Context<AdminEnv>, next: string): Response | null;
  now(): number;
};

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DOCUMENT_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,64}$/;

/** The messages a redirect names in its query, `?ok=` or `?error=`. */
const NOTICES: Record<string, Notice> = {
  "client-created": { kind: "success", text: "Client créé." },
  "settings-saved": { kind: "success", text: "Paramètres enregistrés." },
  "name-taken": { kind: "error", text: "Un client porte déjà ce nom." },
  "alert-not-above-block": {
    kind: "error",
    text: "Le seuil d'alerte doit dépasser le seuil de blocage.",
  },
  "invalid-client": {
    kind: "error",
    text: "Vérifiez le nom, le mail et les seuils (crédits, deux décimales).",
  },
  "threshold-under-floor": {
    kind: "error",
    text: "Seuil de blocage sous le plancher.",
  },
  "gateway-unreachable": {
    kind: "error",
    text: "Passerelle injoignable : rien n'a changé. Réessayez.",
  },
  "client-states-restarted": {
    kind: "success",
    text: "États des clients renvoyés à la passerelle.",
  },
  "invalid-price": {
    kind: "error",
    text: "Prix du crédit et multiple : positifs.",
  },
  "invoice-recorded": {
    kind: "success",
    text: "Facture enregistrée, crédits accordés.",
  },
  "invoice-duplicate": {
    kind: "error",
    text: "Une facture porte déjà ce numéro.",
  },
  "invalid-invoice": {
    kind: "error",
    text: "Vérifiez le numéro, la date, le montant et les crédits.",
  },
  "invoice-paid": { kind: "success", text: "Facture marquée payée." },
  "invoice-not-paid": {
    kind: "error",
    text: "Cette facture est déjà payée, ou n'existe pas.",
  },
  "credit-note-recorded": {
    kind: "success",
    text: "Avoir enregistré, crédits retirés.",
  },
  "credit-note-duplicate": {
    kind: "error",
    text: "Un avoir porte déjà ce numéro.",
  },
  "invalid-credit-note": {
    kind: "error",
    text: "Vérifiez le numéro, la date, le montant, les crédits et la note.",
  },
  "invoice-cancelled": {
    kind: "success",
    text: "Facture annulée par l'avoir, crédits retirés.",
  },
  "over-invoice": {
    kind: "error",
    text: "L'avoir dépasse le reste de la facture.",
  },
  "unknown-invoice": {
    kind: "error",
    text: "Cette facture n'existe pas chez ce client.",
  },
  adjusted: { kind: "success", text: "Ajustement enregistré." },
  "adjustment-replayed": {
    kind: "info",
    text: "Ajustement déjà enregistré : compté une fois.",
  },
  "invalid-adjustment": {
    kind: "error",
    text: "Il faut des crédits non nuls et une note.",
  },
  refunded: { kind: "success", text: "Débit rendu au client." },
  "known-cost-accepted": {
    kind: "success",
    text: "Copies débitées au coût connu.",
  },
  "over-limit": {
    kind: "error",
    text: "Montant au-dessus du plafond d'un mouvement : vérifiez-le ou découpez-le.",
  },
  "refund-refused": {
    kind: "error",
    text: "Ce débit est déjà remboursé, ou n'est pas celui d'une copie.",
  },
  "invalid-refund": {
    kind: "error",
    text: "Un remboursement demande une note.",
  },
  "rate-set": {
    kind: "success",
    text: "Nouveau taux en vigueur (mode manuel).",
  },
  "rate-mode-set": { kind: "success", text: "Mode du taux enregistré." },
  "invalid-rate-mode": {
    kind: "error",
    text: "Choisissez le mode automatique ou manuel.",
  },
  "invalid-rate": {
    kind: "error",
    text: "Taux positif, six décimales au plus.",
  },
  "mail-sent": { kind: "success", text: "Mail de test envoyé." },
  "invoice-reminders-set": {
    kind: "success",
    text: "Relances des factures enregistrées.",
  },
  "invalid-invoice-reminders": {
    kind: "error",
    text: "Choisissez activées ou désactivées.",
  },
  "operator-set": {
    kind: "success",
    text: "Nom enregistré.",
  },
  "invalid-operator": {
    kind: "error",
    text: "120 caractères au plus.",
  },
  "mail-failed": {
    kind: "error",
    text: "Mail de test non parti : voir les journaux de l'admin.",
  },
  "mail-not-configured": {
    kind: "error",
    text: "Aucun serveur de mail réglé.",
  },
};

function noticeOf(c: Context): Notice | null {
  const code = c.req.query("ok") ?? c.req.query("error");
  return code === undefined ? null : (NOTICES[code] ?? null);
}

/** The twelve months up to the month of `now`, newest first. */
function lastMonths(now: number): string[] {
  const date = new Date(now);
  const index = date.getUTCFullYear() * 12 + date.getUTCMonth();
  return Array.from({ length: 12 }, (_, back) => {
    const i = index - back;
    return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
  });
}

const text = (max: number) =>
  z
    .unknown()
    .optional()
    .transform((value) => (typeof value === "string" ? value.trim() : ""))
    .pipe(z.string().max(max));

const decimal = (decimals: number) =>
  text(40).transform((value, ctx) => {
    const parsed = parseDecimal(value, decimals);
    if (parsed === null) {
      ctx.addIssue({ code: "custom", message: "not a decimal" });
      return z.NEVER;
    }
    return parsed;
  });

const clientFormSchema = z.object({
  name: text(120).pipe(z.string().min(1)),
  billingEmail: text(254).pipe(z.email()),
  lowBalanceThreshold: decimal(2).pipe(z.number().nonnegative()),
  blockingThreshold: decimal(2),
  notes: text(1000),
  active: z
    .unknown()
    .optional()
    .transform((value) => value === "yes"),
});

const priceFormSchema = z.object({
  costMultiple: decimal(3).pipe(z.number().positive()),
  creditPrice: decimal(6).pipe(z.number().positive()),
});

/** The settings form as typed, to show it again when it is refused. */
function typedSettings(fields: Record<string, unknown>): ClientSettingsFields {
  const typed = (name: string, max: number) => {
    const value = fields[name];
    return typeof value === "string" ? value.slice(0, max) : "";
  };
  return {
    name: typed("name", 120),
    billingEmail: typed("billingEmail", 254),
    notes: typed("notes", 1000),
    lowBalanceThreshold: typed("lowBalanceThreshold", 40),
    blockingThreshold: typed("blockingThreshold", 40),
    creditPrice: typed("creditPrice", 40),
    costMultiple: typed("costMultiple", 40),
    active: typed("active", 3) === "yes",
  };
}

/**
 * The tariff of the settings form: null when both fields are left empty
 * and the client has no tariff yet; `invalid` otherwise unless both hold.
 */
function priceOf(
  typed: ClientSettingsFields,
  mayBeEmpty: boolean,
):
  | { costMultipleThousandths: number; creditPriceMicroEur: number }
  | null
  | "invalid" {
  if (
    mayBeEmpty &&
    typed.costMultiple.trim() === "" &&
    typed.creditPrice.trim() === ""
  ) {
    return null;
  }
  const parsed = priceFormSchema.safeParse(typed);
  if (!parsed.success) return "invalid";
  return {
    costMultipleThousandths: parsed.data.costMultiple,
    creditPriceMicroEur: parsed.data.creditPrice,
  };
}

/**
 * The tariff « Nouveau client » opens with before any client: fictitious
 * values, there to be changed (a credit at 0,10 €, twice the real cost).
 */
const DEFAULT_PRICE: ClientPrice = {
  id: 0,
  fromAt: "",
  costMultipleThousandths: 2_000,
  creditPriceMicroEur: 100_000,
};

/** How far above the blocking threshold the alert threshold starts: 100 credits. */
const DEFAULT_ALERT_MARGIN_HUNDREDTHS = 10_000;

/** The fields of a client before there is one, for the form's defaults. */
const NO_CLIENT_YET: ClientRecord = {
  id: 0,
  name: "",
  billingEmail: "",
  notes: "",
  lowBalanceThresholdHundredths: 0,
  blockingThresholdHundredths: 0,
  active: true,
  apps: [],
  createdAt: "",
};

/** The cost of the copy « Paramètres » works through: 0,10 USD. */
const EXAMPLE_COPY_MICRO_USD = 100_000;

/** A copy of {@link EXAMPLE_COPY_MICRO_USD} at the client's pricing now. */
function copyExampleOf(pricing: DebitPricing | null): CopyExample | null {
  if (pricing === null) return null;
  const debitHundredths = debitOf(EXAMPLE_COPY_MICRO_USD, pricing);
  return {
    costMicroUsd: EXAMPLE_COPY_MICRO_USD,
    costMicroEur: eurosOfUsd(EXAMPLE_COPY_MICRO_USD, pricing.microEurPerUsd),
    debitHundredths,
    valueMicroEur: eurosOfCredits(debitHundredths, pricing.creditPriceMicroEur),
  };
}

/** The copies the client's overview lists. */
const LATEST_COPIES = 10;

const documentFormSchema = z.object({
  number: text(64).pipe(z.string().regex(DOCUMENT_NUMBER)),
  issuedOn: text(10).pipe(z.string().regex(DAY)),
  amount: decimal(2).pipe(z.number().nonnegative()),
  credits: decimal(2).pipe(z.number().positive()),
});

/**
 * An invoice: its amount before tax, and its credits, or the credit price
 * they are computed at when left empty.
 */
const invoiceFormSchema = z
  .object({
    number: text(64).pipe(z.string().regex(DOCUMENT_NUMBER)),
    issuedOn: text(10).pipe(z.string().regex(DAY)),
    amount: decimal(2).pipe(z.number().nonnegative()),
    credits: text(40),
    creditPrice: text(40),
  })
  .transform((form, ctx) => {
    const credits =
      form.credits === ""
        ? creditsAt(form.amount, parseDecimal(form.creditPrice, 6))
        : parseDecimal(form.credits, 2);
    if (credits === null || credits <= 0) {
      ctx.addIssue({ code: "custom", message: "no credits" });
      return z.NEVER;
    }
    return { ...form, credits };
  });

/** The credits of an amount at a credit price; null without a price. */
function creditsAt(
  amountCents: number,
  creditPriceMicroEur: number | null,
): number | null {
  return creditPriceMicroEur === null || creditPriceMicroEur <= 0
    ? null
    : creditsOfAmount(amountCents, creditPriceMicroEur);
}

const noteSchema = text(500).pipe(z.string().min(1));

/** The keys the gateway holds; null when it cannot be read. */
export async function readGatewayKeys(
  gateway: Pick<GatewayClient, "appKeys" | "appSigningKeys">,
): Promise<GatewayKeys> {
  try {
    const [appKeys, signingKeys] = await Promise.all([
      gateway.appKeys(),
      gateway.appSigningKeys(),
    ]);
    return { appKeys, signingKeys };
  } catch (error) {
    if (error instanceof GatewayUnavailableError) return null;
    throw error;
  }
}

export function addBillingRoutes(
  routes: Hono<AdminEnv>,
  dependencies: {
    readonly billing: Billing;
    readonly gateway: GatewayClient;
    readonly auditLog: AuditLog;
    readonly operatorSettings: OperatorSettings;
  },
  tools: BillingRouteTools,
): void {
  const { billing, gateway, auditLog, operatorSettings } = dependencies;
  const { clients, ledger, reminders, clientStates } = billing;

  /** The client form as a client, or the notice that refuses it. */
  function clientInputOf(
    fields: Record<string, unknown>,
    active: (typed: boolean) => boolean,
  ):
    | ClientInput
    | "error=invalid-client"
    | "error=threshold-under-floor"
    | "error=alert-not-above-block" {
    const parsed = clientFormSchema.safeParse(fields);
    if (!parsed.success) return "error=invalid-client";
    if (parsed.data.blockingThreshold < billing.thresholdFloorHundredths) {
      return "error=threshold-under-floor";
    }
    // Otherwise no balance alert would ever warn before the block.
    if (parsed.data.lowBalanceThreshold <= parsed.data.blockingThreshold) {
      return "error=alert-not-above-block";
    }
    return {
      name: parsed.data.name,
      billingEmail: parsed.data.billingEmail,
      notes: parsed.data.notes,
      lowBalanceThresholdHundredths: parsed.data.lowBalanceThreshold,
      blockingThresholdHundredths: parsed.data.blockingThreshold,
      active: active(parsed.data.active),
    };
  }

  /** The month of the query, or this month. */
  const monthParam = (c: Context) => {
    const month = c.req.query("month") ?? "";
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : monthOf(tools.now());
  };

  /** A month's usage, or null when the gateway cannot be read. */
  async function usageOf(month: string): Promise<MonthUsage | null> {
    try {
      return await gateway.monthUsage(month);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return null;
      throw error;
    }
  }

  function marginOf(
    clientId: number,
    apps: readonly string[],
    month: string,
    usage: MonthUsage | null,
  ) {
    if (usage === null) return null;
    return monthMargin({
      month,
      apps,
      usageRows: usage.rows,
      debited:
        ledger.monthTotals(month).find((t) => t.clientId === clientId) ?? null,
      exchangeRateAt: (at) => clients.exchangeRateAt(at),
      nowMs: tools.now(),
    });
  }

  async function form(c: Context): Promise<Record<string, unknown>> {
    return (await c.req.parseBody()) as Record<string, unknown>;
  }

  /** The client of the path, or null. */
  function clientOf(c: Context) {
    const id = Number(c.req.param("id"));
    return Number.isSafeInteger(id) ? clients.get(id) : null;
  }

  const notFound = (c: Context) =>
    tools.render(c, <p>Ce client n'existe pas.</p>, 404);

  /**
   * A change: checks the passkey, then runs `change` on the client, which
   * names the notice to show on the tab, or asks the operator to confirm
   * first (on the billing tab, where the changes that ask are made).
   */
  function clientChange(
    path: string,
    tab: ClientTab,
    change: (
      c: Context<AdminEnv>,
      clientId: number,
      fields: Record<string, unknown>,
    ) => string | Confirmation,
  ) {
    routes.post(path, async (c) => {
      const client = clientOf(c);
      if (client === null) return notFound(c);
      const back = clientTabPath(client.id, tab);
      const redirect = tools.recentCheckRedirect(c, back);
      if (redirect !== null) return redirect;
      const outcome = change(c, client.id, await form(c));
      if (typeof outcome !== "string") return billingPage(c, client, outcome);
      return c.redirect(`${back}?${outcome}`, 303);
    });
  }

  /** The form's text fields, sent again with a confirmation. */
  const textFields = (fields: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(fields).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[0] !== "csrf",
      ),
    );

  /**
   * A confirmation when a movement of `hundredths` would take the balance
   * below zero, naming the alert the client would be mailed if it crosses
   * the blocking threshold (ADR 0033); null otherwise.
   */
  function negativeBalanceConfirmation(
    c: Context<AdminEnv>,
    clientId: number,
    hundredths: number,
    fields: Record<string, unknown>,
  ): Confirmation | null {
    const before = ledger.balance(clientId);
    const after = before + hundredths;
    const { confirmNegative } = fields;
    if (after >= 0 || confirmNegative === "yes") return null;
    const threshold = clients.get(clientId)?.blockingThresholdHundredths ?? 0;
    const mailed = before >= threshold && after < threshold;
    return {
      text: `Solde après : ${formatCreditsOf(after)}.${mailed ? " Sous le seuil de blocage : appels refusés, mail au client." : ""}`,
      action: new URL(c.req.url).pathname,
      fields: textFields(fields),
      confirmField: "confirmNegative",
    };
  }

  /** What the client's readiness is read from, now. */
  function readinessInput(
    client: ClientRecord,
    keys: GatewayKeys,
  ): ClientReadinessInput {
    return readinessInputOf(
      billing,
      client,
      keys,
      new Date(tools.now()).toISOString(),
    );
  }

  /** The keys read for this page's sidebar, or read now. */
  async function keysOf(c: Context<AdminEnv>): Promise<GatewayKeys> {
    const read = c.get("gatewayKeys");
    return read === undefined ? readGatewayKeys(gateway) : read;
  }

  /**
   * What « Nouveau client » opens with: the tariff and thresholds of the
   * latest client, or fictitious defaults; an alert above the block.
   */
  function newClientDefaults(): NewClientFields {
    const latest = clients
      .list()
      .reduce<ClientRecord | null>(
        (last, client) =>
          last === null || client.id > last.id ? client : last,
        null,
      );
    const price = latest === null ? undefined : clients.prices(latest.id)[0];
    const blocking =
      latest === null
        ? Math.max(0, billing.thresholdFloorHundredths)
        : latest.blockingThresholdHundredths;
    const alert =
      latest !== null &&
      latest.lowBalanceThresholdHundredths > latest.blockingThresholdHundredths
        ? latest.lowBalanceThresholdHundredths
        : blocking + DEFAULT_ALERT_MARGIN_HUNDREDTHS;
    const fields = clientSettingsFields(
      {
        ...(latest ?? NO_CLIENT_YET),
        lowBalanceThresholdHundredths: alert,
        blockingThresholdHundredths: blocking,
      },
      price ?? DEFAULT_PRICE,
    );
    return {
      creditPrice: fields.creditPrice,
      costMultiple: fields.costMultiple,
      lowBalanceThreshold: fields.lowBalanceThreshold,
      blockingThreshold: fields.blockingThreshold,
    };
  }

  routes.get("/clients", async (c) => {
    const keys = await keysOf(c);
    const rows = clients.list().map((client) => ({
      id: client.id,
      name: client.name,
      balanceHundredths: ledger.balance(client.id),
      standing: clientStanding(readinessInput(client, keys)),
    }));
    return tools.render(
      c,
      <ClientsView
        session={tools.pageSession(c)}
        rows={rows}
        waiting={ledger.waitingDebits()}
        gatewayMissing={keys === null}
        newClient={newClientDefaults()}
        thresholdFloorHundredths={billing.thresholdFloorHundredths}
        notice={noticeOf(c)}
      />,
    );
  });

  routes.post("/clients", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/clients");
    if (redirect !== null) return redirect;
    const fields = await form(c);
    const input = clientInputOf({ ...fields, notes: "" }, () => true);
    if (typeof input === "string") return c.redirect(`/clients?${input}`, 303);
    const price = priceOf(typedSettings(fields), true);
    if (price === "invalid") {
      return c.redirect("/clients?error=invalid-price", 303);
    }
    const created = clients.create(input);
    if (created.kind === "name_taken") {
      return c.redirect("/clients?error=name-taken", 303);
    }
    if (price !== null) clients.setPrice(created.id, price);
    return c.redirect(`/clients/${created.id}?ok=client-created`, 303);
  });

  routes.get("/clients/:id", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const month = monthOf(tools.now());
    const input = readinessInput(client, await keysOf(c));
    const history = ledger.dailyBalances(client.id);
    const today = dayIn(tools.now());
    return tools.render(
      c,
      <ClientOverviewView
        session={tools.pageSession(c)}
        client={client}
        balanceHundredths={input.balanceHundredths}
        standing={clientStanding(input)}
        readiness={clientReadiness(input)}
        stateStatus={input.stateStatus}
        history={history}
        projection={projectBalance(
          history,
          today,
          client.blockingThresholdHundredths,
        )}
        today={today}
        month={month}
        monthTotal={
          ledger.monthTotals(month).find((t) => t.clientId === client.id) ??
          null
        }
        latestCopies={ledger
          .statement(client.id, month)
          .slice(-LATEST_COPIES)
          .reverse()}
        unpaidCents={ledger
          .invoices(client.id)
          .reduce((sum, invoice) => sum + Math.max(0, invoice.dueCents), 0)}
        waiting={ledger.waitingDebits().filter((w) => w.clientId === client.id)}
        notice={noticeOf(c)}
      />,
    );
  });

  /** The settings tab; `typed`: a refused form, as typed. */
  function settingsPage(
    c: Context<AdminEnv>,
    client: ClientRecord,
    typed: { fields: ClientSettingsFields; notice: Notice } | null = null,
  ) {
    return tools.render(
      c,
      <ClientSettingsView
        session={tools.pageSession(c)}
        client={client}
        fields={
          typed?.fields ??
          clientSettingsFields(client, clients.prices(client.id)[0])
        }
        thresholdFloorHundredths={billing.thresholdFloorHundredths}
        example={copyExampleOf(
          clients.pricingAt(client.id, new Date(tools.now()).toISOString()),
        )}
        notice={typed?.notice ?? noticeOf(c)}
      />,
      typed === null ? 200 : 400,
    );
  }

  routes.get("/clients/:id/settings", (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    return settingsPage(c, client);
  });

  routes.get("/clients/:id/settings/history", (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    return tools.render(
      c,
      <ClientPriceHistoryView
        session={tools.pageSession(c)}
        client={client}
        prices={clients.prices(client.id)}
      />,
    );
  });

  routes.post("/clients/:id/settings", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const back = clientTabPath(client.id, "settings");
    const redirect = tools.recentCheckRedirect(c, back);
    if (redirect !== null) return redirect;
    const fields = await form(c);
    const typed = typedSettings(fields);
    const refuse = (code: string) =>
      settingsPage(c, client, {
        fields: typed,
        notice: NOTICES[code] as Notice,
      });
    const input = clientInputOf(fields, (active) => active);
    if (typeof input === "string") return refuse(input.slice("error=".length));
    const current = clients.prices(client.id)[0];
    const price = priceOf(typed, current === undefined);
    if (price === "invalid") return refuse("invalid-price");
    const changed = (Object.keys(input) as (keyof ClientInput)[]).some(
      (name) => input[name] !== client[name],
    );
    if (changed && clients.update(client.id, input) === "name_taken") {
      return refuse("name-taken");
    }
    const priceChanged =
      price !== null &&
      (current === undefined ||
        price.costMultipleThousandths !== current.costMultipleThousandths ||
        price.creditPriceMicroEur !== current.creditPriceMicroEur);
    if (priceChanged) clients.setPrice(client.id, price);
    if (changed || priceChanged) billing.syncSoon();
    return c.redirect(`${back}?ok=settings-saved`, 303);
  });

  /** The billing tab; `confirmation`: a change to confirm, shown first. */
  function billingPage(
    c: Context<AdminEnv>,
    client: ClientRecord,
    confirmation: Confirmation | null = null,
  ) {
    return tools.render(
      c,
      <ClientBillingView
        session={tools.pageSession(c)}
        client={client}
        invoices={ledger.invoices(client.id)}
        creditNotes={ledger.creditNotes(client.id)}
        adjustments={ledger
          .movements(client.id)
          .filter((movement) => movement.kind === "adjustment")
          .slice(0, 20)}
        reminders={reminders.list(client.id)}
        invoiceReminders={operatorSettings.invoiceRemindersOn()}
        creditPrice={clients.prices(client.id)[0]?.creditPriceMicroEur ?? null}
        adjustmentKey={randomBytes(16).toString("base64url")}
        today={dayIn(tools.now())}
        confirmation={confirmation}
        notice={noticeOf(c)}
      />,
    );
  }

  routes.get("/clients/:id/billing", (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    return billingPage(c, client);
  });

  clientChange("/clients/:id/invoices", "billing", (c, clientId, fields) => {
    const parsed = invoiceFormSchema.safeParse(fields);
    if (!parsed.success) return "error=invalid-invoice";
    const tariff = clients.prices(clientId)[0]?.creditPriceMicroEur;
    const { confirmTariff } = fields;
    if (tariff !== undefined && confirmTariff !== "yes") {
      // The invoice's price of a credit, in micro-euros, against the tariff.
      const invoiced =
        (BigInt(parsed.data.amount) * 1_000_000n) / BigInt(parsed.data.credits);
      const gap = invoiced - BigInt(tariff);
      if ((gap < 0n ? -gap : gap) * 10n > BigInt(tariff)) {
        return {
          text: `${formatEuros(Number(invoiced))} le crédit, tarif ${formatEuros(tariff)} (écart ${formatShare(Number(gap), tariff)}) : vérifiez le montant et les crédits.`,
          action: new URL(c.req.url).pathname,
          fields: textFields(fields),
          confirmField: "confirmTariff",
        };
      }
    }
    const recorded = ledger.recordInvoice(clientId, {
      number: parsed.data.number,
      issuedOn: parsed.data.issuedOn,
      amountCents: parsed.data.amount,
      creditsHundredths: parsed.data.credits,
    });
    if (recorded.kind === "over_limit") return "error=over-limit";
    if (recorded.kind !== "recorded") return "error=invoice-duplicate";
    billing.syncSoon();
    return "ok=invoice-recorded";
  });

  clientChange(
    "/clients/:id/invoices/:invoiceId/paid",
    "billing",
    (c, clientId, fields) => {
      const paidOn = z
        .object({ paidOn: text(10).pipe(z.string().regex(DAY)) })
        .safeParse(fields);
      const invoiceId = Number(c.req.param("invoiceId"));
      const owned = ledger
        .invoices(clientId)
        .some((invoice) => invoice.id === invoiceId);
      if (!paidOn.success || !owned) return "error=invoice-not-paid";
      return ledger.markInvoicePaid(invoiceId, paidOn.data.paidOn) === "marked"
        ? "ok=invoice-paid"
        : "error=invoice-not-paid";
    },
  );

  /** Records a credit note, against `invoiceId` when it cancels one. */
  function creditNote(
    c: Context<AdminEnv>,
    clientId: number,
    fields: Record<string, unknown>,
    invoiceId: number | undefined,
  ): string | Confirmation {
    const parsed = documentFormSchema
      .extend({ note: noteSchema })
      .safeParse(fields);
    if (!parsed.success) return "error=invalid-credit-note";
    const confirmation = negativeBalanceConfirmation(
      c,
      clientId,
      -parsed.data.credits,
      fields,
    );
    if (confirmation !== null) return confirmation;
    const recorded = ledger.recordCreditNote(clientId, {
      number: parsed.data.number,
      issuedOn: parsed.data.issuedOn,
      amountCents: parsed.data.amount,
      creditsHundredths: parsed.data.credits,
      note: parsed.data.note,
      ...(invoiceId !== undefined && { invoiceId }),
    });
    switch (recorded.kind) {
      case "recorded":
        break;
      case "over_limit":
        return "error=over-limit";
      case "over_invoice":
        return "error=over-invoice";
      case "unknown_invoice":
        return "error=unknown-invoice";
      default:
        return "error=credit-note-duplicate";
    }
    billing.syncSoon();
    const invoice = ledger.invoices(clientId).find((i) => i.id === invoiceId);
    return invoice !== undefined &&
      invoice.paidOn === null &&
      invoice.dueCents === 0
      ? "ok=invoice-cancelled"
      : "ok=credit-note-recorded";
  }

  /** An invoice id of a form; 0, which none has, when it is not one. */
  const invoiceIdOf = (value: unknown) => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  };

  clientChange(
    "/clients/:id/credit-notes",
    "billing",
    (c, clientId, fields) => {
      const { invoiceId } = fields;
      return creditNote(
        c,
        clientId,
        fields,
        invoiceId === undefined || invoiceId === ""
          ? undefined
          : invoiceIdOf(invoiceId),
      );
    },
  );

  clientChange("/clients/:id/adjustments", "billing", (c, clientId, fields) => {
    const parsed = z
      .object({
        credits: decimal(2).pipe(z.number().refine((n) => n !== 0)),
        note: noteSchema,
        idempotencyKey: text(64).pipe(z.string().regex(IDEMPOTENCY_KEY)),
      })
      .safeParse(fields);
    if (!parsed.success) return "error=invalid-adjustment";
    // A form sent again is a replay: nothing to confirm.
    const confirmation = ledger.hasAdjustment(parsed.data.idempotencyKey)
      ? null
      : negativeBalanceConfirmation(c, clientId, parsed.data.credits, fields);
    if (confirmation !== null) return confirmation;
    const adjusted = ledger.adjust(clientId, {
      hundredths: parsed.data.credits,
      note: parsed.data.note,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    if (adjusted.kind === "over_limit") return "error=over-limit";
    if (adjusted.kind === "replayed") return "ok=adjustment-replayed";
    billing.syncSoon();
    return "ok=adjusted";
  });

  clientChange("/clients/:id/accept-known-cost", "overview", (_c, clientId) => {
    ledger.acceptKnownCost(clientId);
    billing.syncSoon();
    return "ok=known-cost-accepted";
  });

  routes.post("/clients/:id/refunds", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const back = `/clients/${client.id}/ledger`;
    const redirect = tools.recentCheckRedirect(c, back);
    if (redirect !== null) return redirect;
    const parsed = z
      .object({
        note: noteSchema,
        movementId: z.coerce.number().int().positive(),
      })
      .safeParse(await form(c));
    if (!parsed.success) {
      return c.redirect(`${back}?error=invalid-refund`, 303);
    }
    const refunded = ledger.refund(
      client.id,
      parsed.data.movementId,
      parsed.data.note,
    );
    if (refunded.kind !== "recorded") {
      return c.redirect(`${back}?error=refund-refused`, 303);
    }
    billing.syncSoon();
    return c.redirect(`${back}?ok=refunded`, 303);
  });

  routes.get("/clients/:id/ledger", (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const before = Number(c.req.query("before"));
    return tools.render(
      c,
      <LedgerView
        session={tools.pageSession(c)}
        client={client}
        balanceHundredths={ledger.balance(client.id)}
        movements={ledger.movements(client.id, {
          ...(Number.isSafeInteger(before) && before > 0 && { before }),
        })}
        notice={noticeOf(c)}
      />,
    );
  });

  routes.get("/clients/:id/statement", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const month = monthParam(c);
    return tools.render(
      c,
      <StatementView
        session={tools.pageSession(c)}
        client={client}
        month={month}
        months={lastMonths(tools.now())}
        lines={ledger.statement(client.id, month)}
        margin={marginOf(client.id, client.apps, month, await usageOf(month))}
      />,
    );
  });

  routes.get("/clients/:id/statement/export", (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const month = monthParam(c);
    const lines = ledger.statement(client.id, month);
    auditLog.append("operator", "statement.exported", {
      clientId: client.id,
      month,
      lines: lines.length,
    });
    // For a French spreadsheet: a BOM, `;` between fields, decimal commas,
    // days and times as the admin shows them.
    const decimals = (value: number, places: number) => {
      const sign = value < 0 ? "-" : "";
      const magnitude = Math.abs(value);
      const scale = 10 ** places;
      return `${sign}${Math.floor(magnitude / scale)},${String(magnitude % scale).padStart(places, "0")}`;
    };
    const header = [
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
    ].join(";");
    const rows = lines.map((line) =>
      [
        formatDateTime(line.at),
        line.app,
        line.copyRef,
        line.attemptRef ?? "",
        line.calls,
        line.callsWithUnknownCost,
        decimals(line.costMicroUsd, 6),
        decimals(line.microEurPerUsd, 6),
        decimals(line.costMicroEur, 6),
        decimals(line.costMultipleThousandths, 3),
        decimals(line.creditPriceMicroEur, 6),
        decimals(line.debitedHundredths, 2),
        decimals(line.valueMicroEur, 6),
        line.refunded ? "oui" : "non",
      ].join(";"),
    );
    return c.body(`\uFEFF${[header, ...rows].join("\r\n")}\r\n`, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="releve-${client.id}-${month}.csv"`,
    });
  });

  routes.get("/settings", (c) => {
    const mailer = reminders.mailerSettings();
    return tools.render(
      c,
      <SettingsView
        session={tools.pageSession(c)}
        rates={clients.exchangeRates()}
        rateFeed={billing.exchangeRates.status()}
        mailer={mailer?.description ?? null}
        operatorEmail={mailer?.operatorEmail ?? null}
        operatorName={operatorSettings.operatorName()}
        invoiceReminders={operatorSettings.invoiceRemindersOn()}
        notice={noticeOf(c)}
      />,
    );
  });

  routes.post("/settings/exchange-rates", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/settings");
    if (redirect !== null) return redirect;
    const parsed = z
      .object({ rate: decimal(6).pipe(z.number().positive()) })
      .safeParse(await form(c));
    if (!parsed.success) {
      return c.redirect("/settings?error=invalid-rate", 303);
    }
    billing.exchangeRates.setByHand(parsed.data.rate);
    billing.syncSoon();
    return c.redirect("/settings?ok=rate-set", 303);
  });

  routes.post("/settings/exchange-rate-mode", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/settings");
    if (redirect !== null) return redirect;
    const parsed = z
      .object({ mode: z.enum(["auto", "manual"]) })
      .safeParse(await form(c));
    if (!parsed.success) {
      return c.redirect("/settings?error=invalid-rate-mode", 303);
    }
    billing.exchangeRates.setMode(parsed.data.mode);
    if (parsed.data.mode === "auto") billing.updateExchangeRateSoon();
    return c.redirect("/settings?ok=rate-mode-set", 303);
  });

  // After a restore of the admin from a backup (runbook): the operator has
  // checked the balances, and restarts every client's version above the
  // gateway's.
  routes.post("/client-states/restart", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/clients");
    if (redirect !== null) return redirect;
    try {
      await clientStates.restartAboveGateway();
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      return c.redirect("/clients?error=gateway-unreachable", 303);
    }
    billing.syncSoon();
    return c.redirect("/clients?ok=client-states-restarted", 303);
  });

  routes.post("/settings/operator", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/settings");
    if (redirect !== null) return redirect;
    const parsed = z
      .object({ operatorName: text(120) })
      .safeParse(await form(c));
    if (!parsed.success) {
      return c.redirect("/settings?error=invalid-operator", 303);
    }
    operatorSettings.setOperatorName(parsed.data.operatorName);
    return c.redirect("/settings?ok=operator-set", 303);
  });

  routes.post("/settings/invoice-reminders", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/settings");
    if (redirect !== null) return redirect;
    const parsed = z
      .object({ invoiceReminders: z.enum(["on", "off"]) })
      .safeParse(await form(c));
    if (!parsed.success) {
      return c.redirect("/settings?error=invalid-invoice-reminders", 303);
    }
    operatorSettings.setInvoiceReminders(parsed.data.invoiceReminders === "on");
    return c.redirect("/settings?ok=invoice-reminders-set", 303);
  });

  routes.post("/settings/test-mail", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/settings");
    if (redirect !== null) return redirect;
    const sent = await reminders.sendTestMail();
    const code =
      sent === "sent"
        ? "ok=mail-sent"
        : sent === "failed"
          ? "error=mail-failed"
          : "error=mail-not-configured";
    return c.redirect(`/settings?${code}`, 303);
  });
}

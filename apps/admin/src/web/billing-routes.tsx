/** @jsxImportSource hono/jsx */
import { randomBytes } from "node:crypto";
import { appNameSchema, type MonthUsage } from "@iamlucasb/metered-protocol";
import type { Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { z } from "zod";
import type { AuditLog } from "../audit-log";
import { projectBalance } from "../billing/balance-projection";
import type { ClientStates } from "../billing/client-states";
import type { ClientInput, ClientRecord, Clients } from "../billing/clients";
import type { Ledger } from "../billing/ledger";
import { monthMargin } from "../billing/margin";
import type { Reminders } from "../billing/reminders";
import { type GatewayClient, GatewayUnavailableError } from "../gateway-client";
import type { OperatorSettings } from "../operator-settings";
import type { AdminEnv } from "./admin-env";
import {
  ClientsView,
  ClientView,
  type Confirmation,
  LedgerView,
  type PriceFormValues,
  SettingsView,
  StatementView,
} from "./billing-views";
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
  "client-updated": { kind: "success", text: "Coordonnées enregistrées." },
  "name-taken": { kind: "error", text: "Un client porte déjà ce nom." },
  "invalid-client": {
    kind: "error",
    text: "Vérifiez le nom, le mail et les seuils (en crédits, deux décimales au plus ; le seuil d'alerte positif).",
  },
  "threshold-under-floor": {
    kind: "error",
    text: "Le seuil de blocage est sous le plancher configuré (THRESHOLD_FLOOR_CREDITS) : la passerelle le refuserait.",
  },
  "gateway-unreachable": {
    kind: "error",
    text: "La passerelle ne répond pas : rien n'a changé. Réessayez.",
  },
  "client-states-restarted": {
    kind: "success",
    text: "Versions reprises au-dessus de celles de la passerelle : les états des clients lui sont renvoyés.",
  },
  "app-attached": { kind: "success", text: "App rattachée." },
  "app-detached": { kind: "success", text: "App détachée." },
  "app-taken": {
    kind: "error",
    text: "Cette app appartient déjà à un client : détachez-la d'abord.",
  },
  "price-set": { kind: "success", text: "Nouveau tarif en vigueur." },
  "invalid-price": {
    kind: "error",
    text: "Le multiple (trois décimales au plus) et le prix du crédit (six décimales au plus) doivent être positifs.",
  },
  "invoice-recorded": {
    kind: "success",
    text: "Facture enregistrée : ses crédits sont accordés.",
  },
  "invoice-duplicate": {
    kind: "error",
    text: "Une facture porte déjà ce numéro.",
  },
  "invalid-invoice": {
    kind: "error",
    text: "Vérifiez le numéro, la date, le montant (deux décimales au plus) et les crédits (positifs).",
  },
  "invoice-paid": { kind: "success", text: "Facture marquée payée." },
  "invoice-not-paid": {
    kind: "error",
    text: "Cette facture est déjà payée, ou n'existe pas.",
  },
  "credit-note-recorded": {
    kind: "success",
    text: "Avoir enregistré : ses crédits sont retirés.",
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
    text: "Facture annulée par l'avoir : elle n'est plus due, aucune relance ne partira, et ses crédits sont retirés du solde.",
  },
  "over-invoice": {
    kind: "error",
    text: "Cet avoir dépasse ce qui reste de la facture : son montant ou ses crédits.",
  },
  "unknown-invoice": {
    kind: "error",
    text: "Cette facture n'existe pas chez ce client.",
  },
  adjusted: { kind: "success", text: "Ajustement enregistré." },
  "adjustment-replayed": {
    kind: "info",
    text: "Cet ajustement était déjà enregistré : il n'a pas été compté deux fois.",
  },
  "invalid-adjustment": {
    kind: "error",
    text: "Un ajustement demande un nombre de crédits non nul (deux décimales au plus) et une note.",
  },
  refunded: { kind: "success", text: "Débit rendu au client." },
  "known-cost-accepted": {
    kind: "success",
    text: "Les copies au coût incomplet seront débitées à leur coût connu.",
  },
  "over-limit": {
    kind: "error",
    text: "Ce montant dépasse le plafond d'un mouvement (MAX_MOVEMENT_CREDITS) : vérifiez-le, ou découpez-le.",
  },
  "refund-refused": {
    kind: "error",
    text: "Ce débit est déjà remboursé, ou n'est pas celui d'une copie.",
  },
  "invalid-refund": {
    kind: "error",
    text: "Un remboursement demande une note.",
  },
  "rate-set": { kind: "success", text: "Nouveau taux en vigueur." },
  "invalid-rate": {
    kind: "error",
    text: "Le taux doit être positif, six décimales au plus.",
  },
  "mail-sent": { kind: "success", text: "Mail de test envoyé." },
  "operator-set": {
    kind: "success",
    text: "Nom de l'opérateur enregistré : il signe les prochains mails.",
  },
  "invalid-operator": {
    kind: "error",
    text: "Le nom tient en 120 caractères au plus.",
  },
  "mail-failed": {
    kind: "error",
    text: "Le mail de test n'est pas parti : voir les journaux de l'admin.",
  },
  "mail-not-configured": {
    kind: "error",
    text: "Aucun serveur SMTP n'est réglé.",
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

const documentFormSchema = z.object({
  number: text(64).pipe(z.string().regex(DOCUMENT_NUMBER)),
  issuedOn: text(10).pipe(z.string().regex(DAY)),
  amount: decimal(2).pipe(z.number().nonnegative()),
  credits: decimal(2).pipe(z.number().positive()),
});

const noteSchema = text(500).pipe(z.string().min(1));

const appFormSchema = z.object({ app: appNameSchema });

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
  ): ClientInput | "error=invalid-client" | "error=threshold-under-floor" {
    const parsed = clientFormSchema.safeParse(fields);
    if (!parsed.success) return "error=invalid-client";
    if (parsed.data.blockingThreshold < billing.thresholdFloorHundredths) {
      return "error=threshold-under-floor";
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
   * names the notice to show, or asks the operator to confirm first.
   */
  function clientChange(
    path: string,
    change: (
      c: Context<AdminEnv>,
      clientId: number,
      fields: Record<string, unknown>,
    ) => string | Confirmation,
  ) {
    routes.post(path, async (c) => {
      const client = clientOf(c);
      if (client === null) return notFound(c);
      const base = `/clients/${client.id}`;
      const redirect = tools.recentCheckRedirect(c, base);
      if (redirect !== null) return redirect;
      const outcome = change(c, client.id, await form(c));
      if (typeof outcome !== "string") {
        return clientPage(c, client, { confirmation: outcome });
      }
      return c.redirect(`${base}?${outcome}`, 303);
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
      text: `Après ce mouvement, le solde passera à ${formatCreditsOf(after)}.${mailed ? " Sous son seuil de blocage, ses appels seront refusés : le client et vous recevrez le mail « Seuil de crédits atteint »." : ""} Confirmez-vous ?`,
      action: new URL(c.req.url).pathname,
      fields: textFields(fields),
      confirmField: "confirmNegative",
    };
  }

  routes.get("/clients", async (c) => {
    const month = monthParam(c);
    const usage = await usageOf(month);
    const current = month === monthOf(tools.now());
    const monthEnd = `${month}-31`;
    const rows = clients.list().map((client) => ({
      client,
      balanceHundredths: ledger.balance(client.id),
      // A past month shows the balance at its end; none before the client.
      shownBalanceHundredths: current
        ? ledger.balance(client.id)
        : client.createdAt.slice(0, 10) > monthEnd
          ? null
          : (ledger
              .dailyBalances(client.id)
              .filter((day) => day.day <= monthEnd)
              .at(-1)?.balanceHundredths ?? 0),
      margin:
        usage === null ? null : marginOf(client.id, client.apps, month, usage),
    }));
    return tools.render(
      c,
      <ClientsView
        session={tools.pageSession(c)}
        month={month}
        months={lastMonths(tools.now())}
        rows={rows}
        currentMonth={current}
        waiting={ledger.waitingReports()}
        usageMissing={usage === null}
        thresholdFloorHundredths={billing.thresholdFloorHundredths}
        notice={noticeOf(c)}
      />,
    );
  });

  routes.post("/clients", async (c) => {
    const redirect = tools.recentCheckRedirect(c, "/clients");
    if (redirect !== null) return redirect;
    const input = clientInputOf(await form(c), () => true);
    if (typeof input === "string") {
      return c.redirect(`/clients?${input}`, 303);
    }
    const created = clients.create(input);
    if (created.kind === "name_taken") {
      return c.redirect("/clients?error=name-taken", 303);
    }
    return c.redirect(`/clients/${created.id}?ok=client-created`, 303);
  });

  /**
   * A client's page; `confirmation`: a change to confirm, shown first;
   * `priceForm`: a refused tariff, as typed.
   */
  async function clientPage(
    c: Context<AdminEnv>,
    client: ClientRecord,
    shown: {
      readonly confirmation?: Confirmation;
      readonly priceForm?: PriceFormValues;
      readonly notice?: Notice;
      readonly status?: 200 | 400;
    } = {},
  ) {
    const month = monthOf(tools.now());
    let freeApps: string[] | null;
    let usage: MonthUsage | null;
    try {
      const [keys, monthUsage] = await Promise.all([
        gateway.appKeys(),
        gateway.monthUsage(month),
      ]);
      usage = monthUsage;
      freeApps = [
        ...new Set(
          keys.filter((key) => key.revokedAt === null).map((key) => key.app),
        ),
      ]
        .filter((app) => clients.clientOfApp(app) === null)
        .sort();
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      freeApps = null;
      usage = null;
    }
    const today = dayIn(tools.now());
    const history = ledger.dailyBalances(client.id);
    return tools.render(
      c,
      <ClientView
        session={tools.pageSession(c)}
        client={client}
        balanceHundredths={ledger.balance(client.id)}
        history={history}
        projection={projectBalance(history, today)}
        month={month}
        margin={marginOf(client.id, client.apps, month, usage)}
        prices={clients.prices(client.id)}
        invoices={ledger.invoices(client.id)}
        creditNotes={ledger.creditNotes(client.id)}
        adjustments={ledger
          .movements(client.id)
          .filter((movement) => movement.kind === "adjustment")
          .slice(0, 20)}
        reminders={reminders.list(client.id)}
        waiting={ledger
          .waitingReports()
          .filter((w) => w.clientId === client.id)}
        freeApps={freeApps}
        adjustmentKey={randomBytes(16).toString("base64url")}
        today={today}
        notice={shown.notice ?? noticeOf(c)}
        confirmation={shown.confirmation ?? null}
        priceForm={shown.priceForm ?? null}
        stateStatus={clientStates.status(client.id)}
        thresholdFloorHundredths={billing.thresholdFloorHundredths}
      />,
      shown.status ?? 200,
    );
  }

  routes.get("/clients/:id", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    return clientPage(c, client);
  });

  clientChange("/clients/:id", (_c, clientId, fields) => {
    const input = clientInputOf(fields, (typed) => typed);
    if (typeof input === "string") return input;
    const outcome = clients.update(clientId, input);
    if (outcome === "name_taken") return "error=name-taken";
    billing.syncSoon();
    return "ok=client-updated";
  });

  clientChange("/clients/:id/apps", (_c, clientId, fields) => {
    const parsed = appFormSchema.safeParse(fields);
    if (!parsed.success) return "error=app-taken";
    if (clients.attachApp(clientId, parsed.data.app) !== "attached") {
      return "error=app-taken";
    }
    billing.syncSoon();
    return "ok=app-attached";
  });

  clientChange("/clients/:id/apps/detach", (_c, clientId, fields) => {
    const parsed = appFormSchema.safeParse(fields);
    if (parsed.success) clients.detachApp(clientId, parsed.data.app);
    billing.syncSoon();
    return "ok=app-detached";
  });

  routes.post("/clients/:id/prices", async (c) => {
    const client = clientOf(c);
    if (client === null) return notFound(c);
    const base = `/clients/${client.id}`;
    const redirect = tools.recentCheckRedirect(c, base);
    if (redirect !== null) return redirect;
    const fields = await form(c);
    const parsed = priceFormSchema.safeParse(fields);
    if (!parsed.success) {
      const typed = (value: unknown) =>
        typeof value === "string" ? value.slice(0, 40) : "";
      const { costMultiple, creditPrice } = fields;
      return clientPage(c, client, {
        priceForm: {
          costMultiple: typed(costMultiple),
          creditPrice: typed(creditPrice),
        },
        notice: NOTICES["invalid-price"] as Notice,
        status: 400,
      });
    }
    clients.setPrice(client.id, {
      costMultipleThousandths: parsed.data.costMultiple,
      creditPriceMicroEur: parsed.data.creditPrice,
    });
    billing.syncSoon();
    return c.redirect(`${base}?ok=price-set`, 303);
  });

  clientChange("/clients/:id/invoices", (c, clientId, fields) => {
    const parsed = documentFormSchema.safeParse(fields);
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
          text: `Cette facture revient à ${formatEuros(Number(invoiced))} le crédit, alors que le tarif du client est de ${formatEuros(tariff)} le crédit (écart de ${formatShare(Number(gap), tariff)}). Vérifiez le montant et les crédits. Confirmez-vous ?`,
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

  /** An invoice id of a form or a path; 0, which none has, when it is not one. */
  const invoiceIdOf = (value: unknown) => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  };

  clientChange("/clients/:id/credit-notes", (c, clientId, fields) => {
    const { invoiceId } = fields;
    return creditNote(
      c,
      clientId,
      fields,
      invoiceId === undefined || invoiceId === ""
        ? undefined
        : invoiceIdOf(invoiceId),
    );
  });

  clientChange(
    "/clients/:id/invoices/:invoiceId/cancel",
    (c, clientId, fields) =>
      creditNote(c, clientId, fields, invoiceIdOf(c.req.param("invoiceId"))),
  );

  clientChange("/clients/:id/adjustments", (c, clientId, fields) => {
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

  clientChange("/clients/:id/accept-known-cost", (_c, clientId) => {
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
      "Signalée le",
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
        line.attemptRef,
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
        mailer={mailer?.description ?? null}
        operatorEmail={mailer?.operatorEmail ?? null}
        operatorName={operatorSettings.operatorName()}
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
    clients.setExchangeRate(parsed.data.rate);
    billing.syncSoon();
    return c.redirect("/settings?ok=rate-set", 303);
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

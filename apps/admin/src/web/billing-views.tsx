/** @jsxImportSource hono/jsx */

import type { BalanceProjection } from "../billing/balance-projection";
import type { ClientStateStatus } from "../billing/client-states";
import type {
  ClientPrice,
  ClientRecord,
  ExchangeRate,
} from "../billing/clients";
import type {
  BalanceDay,
  CreditNote,
  Invoice,
  Movement,
  MovementKind,
  StatementLine,
  WaitingReports,
} from "../billing/ledger";
import type { MonthMargin } from "../billing/margin";
import type { ReminderKind, ReminderListing } from "../billing/reminders";
import { TrendChart } from "./charts";
import {
  dayIn,
  displayTimeZoneName,
  formatCents,
  formatCountOf,
  formatCredits,
  formatCreditsOf,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatRate,
  formatShare,
  formatUsd,
  monthLabel,
  shortMonthLabel,
} from "./format";
import {
  ActionForm,
  balanceStateOf,
  type Notice,
  Page,
  type PageSession,
  Panel,
  StateBadge,
} from "./layout";
import { Kpi, MonthTabs } from "./usage-views";

// The screens of the clients and their credits (ADR 0018, ADR 0020), in
// French. Credits in hundredths, euros in micro-euros or cents, shown with
// two decimals; every change needs a recent passkey check.

const RECENT_HINT =
  "Chaque modification demande une vérification par passkey de moins de 15 minutes et s'inscrit au journal.";

/** A tariff as the operator typed it, kept when it is refused. */
export type PriceFormValues = {
  readonly costMultiple: string;
  readonly creditPrice: string;
};

/** A change the operator confirms before it is made: its form, sent again. */
export type Confirmation = {
  readonly text: string;
  readonly action: string;
  /** The form's fields as sent. */
  readonly fields: Readonly<Record<string, string>>;
  /** The field sent as `yes` to confirm. */
  readonly confirmField: string;
};

/** Asks to confirm a change: the same form again, with the confirmation. */
function ConfirmationPanel(props: {
  confirmation: Confirmation;
  csrfToken: string;
  back: string;
}) {
  const { confirmation } = props;
  return (
    <section class="notice notice-warn confirmation" role="alert">
      <p>
        <strong>À confirmer.</strong> {confirmation.text}
      </p>
      <ActionForm
        action={confirmation.action}
        csrfToken={props.csrfToken}
        needsRecentCheck
        class="inline"
      >
        {Object.entries(confirmation.fields)
          .filter(([name]) => name !== confirmation.confirmField)
          .map(([name, value]) => (
            <input type="hidden" name={name} value={value} />
          ))}
        <input type="hidden" name={confirmation.confirmField} value="yes" />
        <button type="submit">Confirmer</button>
        <a class="button secondary" href={props.back}>
          Annuler
        </a>
      </ActionForm>
    </section>
  );
}

/** A client with what the list shows of it. */
export type ClientRow = {
  readonly client: ClientRecord;
  /** The balance now: the client's state. */
  readonly balanceHundredths: number;
  /** The balance at the end of the month shown; null before the client. */
  readonly shownBalanceHundredths: number | null;
  readonly margin: MonthMargin | null;
};

function Credits(props: { hundredths: number; signed?: boolean }) {
  const text = formatCredits(props.hundredths);
  return (
    <span class={props.hundredths < 0 ? "negative" : undefined}>
      {props.signed && props.hundredths > 0 ? `+${text}` : text}
    </span>
  );
}

function Euros(props: { microEur: number | null }) {
  if (props.microEur === null) {
    return <span title="Aucun taux USD → EUR en vigueur">—</span>;
  }
  return (
    <span class={props.microEur < 0 ? "negative" : undefined}>
      {formatEuros(props.microEur)}
    </span>
  );
}

const WAITING_REASONS: Record<WaitingReports["reason"], string> = {
  no_client: "l'app n'est rattachée à aucun client",
  no_pricing: "aucun tarif ou taux en vigueur à la date du rapport",
  unknown_cost:
    "certains de leurs appels n'ont pas de coût connu (modèle absent de la grille de prix, ou usage illisible)",
};

function WaitingNotice(props: {
  waiting: readonly WaitingReports[];
  /** On a client's page: the form to debit the known cost. */
  acceptKnownCost?: { readonly action: string; readonly csrfToken: string };
}) {
  if (props.waiting.length === 0) return null;
  const unknownCost = props.waiting.some((w) => w.reason === "unknown_cost");
  return (
    <div class="notice notice-warn" role="status">
      <strong>Copies signalées et pas encore débitées.</strong>
      <ul>
        {props.waiting.map((w) => (
          <li>
            <code>{w.app}</code> : {formatCountOf(w.reports, "copie", "copies")}
            , car {WAITING_REASONS[w.reason]}.
          </li>
        ))}
      </ul>
      Elles seront débitées au tarif de leur date dès que c'est possible.
      {unknownCost && props.acceptKnownCost !== undefined && (
        <ActionForm
          action={props.acceptKnownCost.action}
          csrfToken={props.acceptKnownCost.csrfToken}
          needsRecentCheck
          confirm="Débiter ces copies à leur coût connu ? Le coût des appels sans coût connu restera à votre charge."
          class="inline"
        >
          <span class="hint">
            Coût incomplet : complétez la grille de prix pour les prochaines
            copies ; pour celles-ci, le coût des appels sans coût connu reste à
            votre charge si vous les débitez.
          </span>
          <button type="submit" class="secondary">
            Débiter au coût connu
          </button>
        </ActionForm>
      )}
    </div>
  );
}

function ClientFields(props: {
  client?: ClientRecord;
  /** The lowest blocking threshold allowed, in hundredths. */
  thresholdFloorHundredths: number;
}) {
  const client = props.client;
  return (
    <>
      <label>
        Nom
        <input name="name" required maxlength={120} value={client?.name} />
      </label>
      <label>
        Mail de facturation (relances, alertes)
        <input
          name="billingEmail"
          type="email"
          required
          maxlength={254}
          value={client?.billingEmail}
          placeholder="facturation@client.example"
        />
      </label>
      <label>
        Seuil d'alerte (crédits)
        <input
          name="lowBalanceThreshold"
          required
          inputmode="decimal"
          value={
            client === undefined
              ? "0"
              : formatCredits(client.lowBalanceThresholdHundredths)
          }
        />
      </label>
      <label>
        Seuil de blocage (crédits, plancher :{" "}
        {formatCredits(props.thresholdFloorHundredths)})
        <input
          name="blockingThreshold"
          required
          inputmode="decimal"
          value={
            client === undefined
              ? "0"
              : formatCredits(client.blockingThresholdHundredths)
          }
        />
      </label>
      <label class="wide">
        Notes
        <input name="notes" maxlength={1000} value={client?.notes} />
      </label>
    </>
  );
}

export function ClientsView(props: {
  session: PageSession;
  month: string;
  months: readonly string[];
  rows: readonly ClientRow[];
  /** The month shown is this month: its balance is today's. */
  currentMonth: boolean;
  waiting: readonly WaitingReports[];
  /** The gateway could not be read: no real cost, no margin. */
  usageMissing: boolean;
  /** The lowest blocking threshold allowed, in hundredths. */
  thresholdFloorHundredths: number;
  notice?: Notice | null;
}) {
  return (
    <Page
      title="Clients"
      screen="clients"
      session={props.session}
      notice={props.notice}
      actions={
        <MonthTabs
          action="/clients"
          month={props.month}
          months={props.months}
        />
      }
    >
      {props.usageMissing && (
        <p class="notice notice-error">
          La passerelle n'a pas pu être lue : le coût réel et la marge manquent.
        </p>
      )}
      <WaitingNotice
        waiting={props.waiting.filter((w) => w.clientId === null)}
      />
      <Panel
        title="Clients"
        meta={
          <span>
            {formatCountOf(props.rows.length, "client", "clients")},{" "}
            {monthLabel(props.month)}
          </span>
        }
      >
        {props.rows.length === 0 ? (
          <p class="empty">Aucun client.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>État</th>
                <th>Client</th>
                <th>Apps</th>
                <th class="num">
                  {props.currentMonth
                    ? "Solde (crédits)"
                    : "Solde en fin de mois (crédits)"}
                </th>
                <th class="num">Consommé (crédits)</th>
                <th class="num">Consommé (€)</th>
                <th class="num">Coût réel (€)</th>
                <th class="num">Marge (€)</th>
                <th class="num">Marge (%)</th>
              </tr>
            </thead>
            <tbody>
              {props.rows.map(
                ({
                  client,
                  balanceHundredths,
                  shownBalanceHundredths,
                  margin,
                }) => (
                  <tr class={client.active ? undefined : "muted"}>
                    <td>
                      <StateBadge
                        state={balanceStateOf(client, balanceHundredths)}
                      />
                    </td>
                    <td>
                      <a href={`/clients/${client.id}`}>{client.name}</a>
                    </td>
                    <td>
                      {client.apps.length === 0 ? (
                        <span class="dim">aucune</span>
                      ) : (
                        client.apps.map((app) => (
                          <code class="app-tag">{app}</code>
                        ))
                      )}
                    </td>
                    <td class="num">
                      {shownBalanceHundredths === null ? (
                        <span class="dim" title="Client créé après ce mois">
                          —
                        </span>
                      ) : (
                        <Credits hundredths={shownBalanceHundredths} />
                      )}
                    </td>
                    <td class="num">
                      {formatCredits(margin?.debitedHundredths ?? 0)}
                    </td>
                    <td class="num">
                      <Euros microEur={margin?.valueMicroEur ?? 0} />
                    </td>
                    <td class="num">
                      <Euros microEur={margin?.realCostMicroEur ?? null} />
                    </td>
                    <td class="num">
                      <Euros microEur={margin?.marginMicroEur ?? null} />
                    </td>
                    <td class="num dim">
                      {margin?.marginMicroEur == null
                        ? "—"
                        : formatShare(
                            margin.marginMicroEur,
                            margin.valueMicroEur,
                          )}
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}
        <p class="panel-foot hint">
          Consommé : les crédits débités en {monthLabel(props.month)},
          remboursements déduits, et leur valeur au prix du crédit du client.
          Coût réel : tous les appels des apps du client ce mois-ci (tentatives
          en échec, copies jamais signalées et appels internes compris), au taux
          USD → EUR en vigueur à la fin du mois.
        </p>
      </Panel>

      <details class="panel disclosure">
        <summary>Nouveau client</summary>
        <div class="panel-body">
          <p class="hint">{RECENT_HINT}</p>
          <ActionForm
            action="/clients"
            csrfToken={props.session.csrfToken}
            needsRecentCheck
            class="inline"
          >
            <ClientFields
              thresholdFloorHundredths={props.thresholdFloorHundredths}
            />
            <button type="submit">Créer le client</button>
          </ActionForm>
        </div>
      </details>
    </Page>
  );
}

const REMINDER_LABELS: Record<ReminderKind, string> = {
  invoice_30: "Facture impayée à 30 jours",
  invoice_45: "Facture impayée à 45 jours",
  invoice_60: "Facture impayée à 60 jours",
  low_balance: "Solde sous le seuil",
  threshold_reached: "Seuil de blocage atteint",
  credits_restored: "Crédits rétablis",
  zero_balance: "Solde épuisé",
};

function ClientTabs(props: {
  client: ClientRecord;
  current: "summary" | "ledger" | "statement";
}) {
  const tabs = [
    { key: "summary", href: `/clients/${props.client.id}`, label: "Fiche" },
    {
      key: "ledger",
      href: `/clients/${props.client.id}/ledger`,
      label: "Registre",
    },
    {
      key: "statement",
      href: `/clients/${props.client.id}/statement`,
      label: "Relevé mensuel",
    },
  ] as const;
  return (
    <nav class="tabs" aria-label="Pages du client">
      {tabs.map((tab) => (
        <a
          href={tab.href}
          aria-current={tab.key === props.current ? "page" : undefined}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}

/** The days the balance chart draws: the past, and the projection after. */
const HISTORY_DAYS = 90;
const MIN_HISTORY_DAYS = 7;
const PROJECTION_DAYS = 30;
const DAY_MS = 86_400_000;

function dayAfter(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) /
      DAY_MS,
  );
}

/** What the projection says, in a sentence. */
function projectionText(projection: BalanceProjection): string {
  switch (projection.kind) {
    case "spent":
      return "Solde épuisé : recréditez-le par une facture ou un ajustement.";
    case "no_consumption":
      return "Aucune consommation sur les 30 derniers jours : pas de projection.";
    case "zero_on":
      return `Au rythme des 30 derniers jours (${formatCreditsOf(Math.round(projection.consumedHundredths / 30))} par jour), zéro vers le ${formatDay(projection.day)}.`;
  }
}

/**
 * The balance over the last 90 days, from the client's creation when it is
 * more recent (a week at least), and where it heads for 30 more.
 */
function BalanceChart(props: {
  history: readonly BalanceDay[];
  projection: BalanceProjection;
  today: string;
  /** The day the client was created, `YYYY-MM-DD`. */
  createdOn: string;
}) {
  const historyDays = Math.min(
    HISTORY_DAYS,
    Math.max(MIN_HISTORY_DAYS, daysBetween(props.createdOn, props.today) + 1),
  );
  const start = dayAfter(props.today, -(historyDays - 1));
  const days = Array.from({ length: historyDays + PROJECTION_DAYS }, (_, i) =>
    dayAfter(start, i),
  );
  let balance =
    props.history.filter((d) => d.day < start).at(-1)?.balanceHundredths ?? 0;
  const byDay = new Map(props.history.map((d) => [d.day, d]));
  const values = days.slice(0, historyDays).map((day) => {
    balance = byDay.get(day)?.balanceHundredths ?? balance;
    return balance;
  });
  const p = props.projection;
  let projection: { index: number; value: number } | null = null;
  let label: string | undefined;
  if (p.kind === "zero_on") {
    const toZero = daysBetween(props.today, p.day);
    if (toZero <= PROJECTION_DAYS) {
      projection = { index: historyDays - 1 + toZero, value: 0 };
      label = `zéro vers le ${formatDay(p.day).slice(0, 5)}`;
    } else {
      projection = {
        index: days.length - 1,
        value: p.balanceHundredths - p.consumedHundredths,
      };
    }
  }
  const shown = props.history.filter((d) => d.day >= start);
  return (
    <TrendChart
      id="balance-trend"
      title="Solde du client sur 90 jours, et sa projection"
      summary={`Le solde en crédits jour par jour depuis le ${formatDay(start)}, ${formatCreditsOf(values.at(-1) ?? 0)} aujourd'hui. ${projectionText(p)}`}
      days={days}
      values={values}
      projection={projection}
      {...(label !== undefined && { projectionLabel: label })}
      axisLabels={days.map((day, i) =>
        i === historyDays - 1
          ? "auj."
          : day.endsWith("-01") && Math.abs(i - (historyDays - 1)) > 6
            ? shortMonthLabel(day.slice(0, 7))
            : "",
      )}
      format={formatCredits}
      formatTick={(hundredths) => formatCredits(hundredths).replace(/,00$/, "")}
      width={860}
      height={160}
      table={
        <table>
          <thead>
            <tr>
              <th>Jour</th>
              <th class="num">Solde (crédits)</th>
              <th class="num">Consommé (crédits)</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((d) => (
              <tr>
                <td>{formatDay(d.day)}</td>
                <td class="num">{formatCredits(d.balanceHundredths)}</td>
                <td class="num">{formatCredits(d.consumedHundredths)}</td>
              </tr>
            ))}
            {p.kind === "zero_on" && (
              <tr>
                <td>{formatDay(p.day)} (projection)</td>
                <td class="num">0,00</td>
                <td class="num" />
              </tr>
            )}
          </tbody>
        </table>
      }
    />
  );
}

/** Credit notes cancel the invoice's whole amount: nothing is due any more. */
function invoiceCancelled(invoice: Invoice): boolean {
  return (
    invoice.creditNoteNumbers.length > 0 &&
    invoice.cancelledCents >= invoice.amountCents
  );
}

/** An invoice's state: paid, cancelled, or due with its actions. */
function InvoiceState(props: {
  invoice: Invoice;
  /** The invoice's path: `/paid` and `/cancel` follow it. */
  action: string;
  csrfToken: string;
  today: string;
}) {
  const { invoice } = props;
  const notes = invoice.creditNoteNumbers.join(", ");
  if (invoiceCancelled(invoice)) {
    return <span class="badge badge-muted">annulée par l'avoir {notes}</span>;
  }
  if (invoice.paidOn !== null) {
    return (
      <span class="badge badge-ok">payée le {formatDay(invoice.paidOn)}</span>
    );
  }
  return (
    <>
      <ActionForm
        action={`${props.action}/paid`}
        csrfToken={props.csrfToken}
        needsRecentCheck
        class="inline row-form"
      >
        <span class="badge badge-warn">
          à payer
          {invoice.cancelledCents > 0 &&
            ` : reste ${formatCents(invoice.dueCents)}`}
        </span>
        <input
          name="paidOn"
          type="date"
          required
          value={props.today}
          aria-label="Payée le"
        />
        <button type="submit" class="secondary small">
          Marquer payée
        </button>
      </ActionForm>
      <a href={`#cancel-${invoice.id}`} class="small">
        Annuler la facture
      </a>
    </>
  );
}

/** Cancels an invoice still due by its credit note, in full or in part. */
function CancelInvoiceForm(props: {
  invoice: Invoice;
  /** The invoice's path: `/cancel` follows it. */
  action: string;
  csrfToken: string;
  today: string;
}) {
  const { invoice } = props;
  const leftCredits =
    invoice.creditsHundredths - invoice.cancelledCreditsHundredths;
  return (
    <details class="disclosure" id={`cancel-${invoice.id}`}>
      <summary>Annuler la facture {invoice.number}</summary>
      <p class="hint">
        Émettez d'abord l'avoir dans la plateforme de facturation, puis
        enregistrez-le ici : la facture n'est plus due pour le montant annulé,
        et les crédits indiqués sortent du solde. Un montant plus petit que ce
        qui reste l'annule en partie.
      </p>
      <ActionForm
        action={`${props.action}/cancel`}
        csrfToken={props.csrfToken}
        needsRecentCheck
        confirm={`Annuler la facture ${invoice.number} par cet avoir ? Les crédits indiqués sortent du solde ; ce qui en est annulé n'est plus relancé.`}
        class="inline"
      >
        <label>
          N° d'avoir
          <input name="number" required maxlength={64} />
        </label>
        <label>
          Date
          <input name="issuedOn" type="date" required value={props.today} />
        </label>
        <label>
          Montant annulé (€)
          <input
            name="amount"
            required
            inputmode="decimal"
            value={formatCents(invoice.dueCents).slice(0, -2)}
          />
        </label>
        <label>
          Crédits retirés
          <input
            name="credits"
            required
            inputmode="decimal"
            value={formatCredits(leftCredits)}
          />
        </label>
        <label class="wide">
          Note (obligatoire)
          <input name="note" required maxlength={500} />
        </label>
        <button type="submit" class="danger">
          Annuler la facture
        </button>
      </ActionForm>
    </details>
  );
}

/**
 * Where the client's state stands on the gateway: a change is applied only
 * once the gateway confirmed its version (ADR 0031).
 */
function ClientStatePanel(props: {
  status: ClientStateStatus;
  csrfToken: string;
}) {
  const { status } = props;
  switch (status.kind) {
    case "confirmed":
      return (
        <p class="hint" role="status">
          À jour sur la passerelle (version {status.version}).
        </p>
      );
    case "pending":
      return (
        <div class="notice notice-warn" role="status">
          <strong>En attente de la passerelle.</strong> La dernière modification
          ne s'applique qu'une fois sa version confirmée par la passerelle ;
          l'admin la renvoie à chaque synchronisation (toutes les 30 secondes).
        </div>
      );
    case "unpriced":
      return (
        <div class="notice notice-warn" role="status">
          <strong>Aucun état envoyé à la passerelle.</strong> Fixez le tarif du
          client et le taux de change : sans eux, la passerelle ne connaît ni
          son solde ni son seuil.
        </div>
      );
    case "under_floor":
      return (
        <div class="notice notice-error" role="status">
          <strong>La passerelle refuse la version {status.version}</strong> : le
          seuil de blocage est sous son plancher. Corrigez le seuil dans les
          coordonnées.
        </div>
      );
    case "needs_restart":
      return (
        <div class="notice notice-error" role="status">
          <strong>
            La passerelle détient la version {status.gatewayVersion ?? "—"}
          </strong>
          , que l'admin ne peut pas suivre (version {status.version} ici) : un
          admin ou une passerelle restauré d'une sauvegarde ? Rien n'est envoyé
          tant que vous n'avez pas vérifié les soldes (runbook, «
          Resynchronising the client states ») puis repris au-dessus de la
          passerelle.
          <ActionForm
            action="/client-states/restart"
            csrfToken={props.csrfToken}
            needsRecentCheck
            confirm="Reprendre les versions de tous les clients au-dessus de celles de la passerelle ? Les états de l'admin remplaceront ceux qu'elle détient."
            class="inline"
          >
            <button type="submit" class="danger">
              Reprendre au-dessus de la passerelle
            </button>
          </ActionForm>
        </div>
      );
  }
}

export function ClientView(props: {
  session: PageSession;
  client: ClientRecord;
  balanceHundredths: number;
  history: readonly BalanceDay[];
  projection: BalanceProjection;
  month: string;
  margin: MonthMargin | null;
  prices: readonly ClientPrice[];
  invoices: readonly Invoice[];
  creditNotes: readonly CreditNote[];
  /** The latest adjustments, newest first. */
  adjustments: readonly Movement[];
  reminders: readonly ReminderListing[];
  waiting: readonly WaitingReports[];
  /** Apps with an active key and no client; null when the gateway could not be read. */
  freeApps: readonly string[] | null;
  /** The idempotency key of the adjustment form. */
  adjustmentKey: string;
  today: string;
  notice?: Notice | null;
  /** A change to confirm before it is made, shown first. */
  confirmation?: Confirmation | null;
  /** A refused tariff, as typed: its form opens with it. */
  priceForm?: PriceFormValues | null;
  /** Where the client's state stands on the gateway (ADR 0031). */
  stateStatus: ClientStateStatus;
  /** The lowest blocking threshold allowed, in hundredths. */
  thresholdFloorHundredths: number;
}) {
  const { client, session } = props;
  const base = `/clients/${client.id}`;
  const price = props.prices[0];
  const state = balanceStateOf(client, props.balanceHundredths);
  const unpaid = props.invoices.filter((i) => i.dueCents > 0);
  return (
    <Page
      title={client.name}
      screen="clients"
      clientId={client.id}
      crumbs={[{ href: "/clients", label: "Clients" }]}
      session={session}
      notice={props.notice}
      actions={<ClientTabs client={client} current="summary" />}
    >
      <div class="split">
        <aside class="props">
          <p>
            <StateBadge state={state} />
          </p>
          <p class="balance num">
            <Credits hundredths={props.balanceHundredths} />
            <small>crédits</small>
          </p>
          <p class="hint">{projectionText(props.projection)}</p>
          <dl>
            <dt>Mail</dt>
            <dd class="mail">{client.billingEmail}</dd>
            <dt>Seuil d'alerte</dt>
            <dd class="num">
              {formatCredits(client.lowBalanceThresholdHundredths)}
            </dd>
            <dt>Seuil de blocage</dt>
            <dd class="num">
              {formatCredits(client.blockingThresholdHundredths)}
            </dd>
            <dt>Tarif</dt>
            <dd class="num">
              {price === undefined
                ? "aucun"
                : `${formatMultiple(price.costMultipleThousandths)} le coût`}
            </dd>
            <dt>Prix du crédit</dt>
            <dd class="num">
              {price === undefined
                ? "—"
                : formatEuros(price.creditPriceMicroEur)}
            </dd>
            <dt title={monthLabel(props.month)}>
              Consommé ({shortMonthLabel(props.month)})
            </dt>
            <dd class="num">
              {formatCredits(props.margin?.debitedHundredths ?? 0)} cr.
            </dd>
            <dt>Valeur consommée</dt>
            <dd class="num">{formatEuros(props.margin?.valueMicroEur ?? 0)}</dd>
            <dt>Marge ({shortMonthLabel(props.month)})</dt>
            <dd class="num">
              <Euros microEur={props.margin?.marginMicroEur ?? null} />
            </dd>
            <dt>Impayé</dt>
            <dd class={unpaid.length > 0 ? "num warn" : "num"}>
              {formatCents(unpaid.reduce((sum, i) => sum + i.dueCents, 0))}
            </dd>
            <dt>Client depuis</dt>
            <dd class="num">{formatDay(client.createdAt.slice(0, 10))}</dd>
          </dl>
          {client.notes !== "" && <p class="hint">{client.notes}</p>}
        </aside>

        <div class="split-main">
          <ClientStatePanel
            status={props.stateStatus}
            csrfToken={session.csrfToken}
          />
          {props.confirmation != null && (
            <ConfirmationPanel
              confirmation={props.confirmation}
              csrfToken={session.csrfToken}
              back={base}
            />
          )}
          <WaitingNotice
            waiting={props.waiting}
            acceptKnownCost={{
              action: `${base}/accept-known-cost`,
              csrfToken: session.csrfToken,
            }}
          />
          <Panel
            title="Solde"
            meta={<span>jusqu'à 90 jours, projection sur 30</span>}
          >
            <BalanceChart
              history={props.history}
              projection={props.projection}
              today={props.today}
              createdOn={dayIn(Date.parse(client.createdAt))}
            />
          </Panel>

          <Panel
            title="Factures"
            meta={
              <span>
                {formatCountOf(props.invoices.length, "facture", "factures")}
              </span>
            }
          >
            {props.invoices.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>N°</th>
                    <th>Date</th>
                    <th class="num">Montant</th>
                    <th class="num">Crédits</th>
                    <th>Payée</th>
                  </tr>
                </thead>
                <tbody>
                  {props.invoices.map((invoice) => (
                    <tr class={invoiceCancelled(invoice) ? "muted" : undefined}>
                      <td>
                        <code>{invoice.number}</code>
                      </td>
                      <td class="mono">{formatDay(invoice.issuedOn)}</td>
                      <td class="num">{formatCents(invoice.amountCents)}</td>
                      <td class="num">
                        {formatCredits(invoice.creditsHundredths)}
                      </td>
                      <td>
                        <InvoiceState
                          invoice={invoice}
                          action={`${base}/invoices/${invoice.id}`}
                          csrfToken={session.csrfToken}
                          today={props.today}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {props.invoices
              .filter((invoice) => invoice.dueCents > 0)
              .map((invoice) => (
                <CancelInvoiceForm
                  invoice={invoice}
                  action={`${base}/invoices/${invoice.id}`}
                  csrfToken={session.csrfToken}
                  today={props.today}
                />
              ))}
            <p class="panel-note hint">
              Les factures sont émises dans la plateforme de facturation
              électronique, jamais ici : l'admin n'en garde que la référence.
              Une facture enregistrée accorde ses crédits ; sans paiement, des
              relances partent à 30, 45 et 60 jours. Une facture ne s'efface pas
              : elle s'annule par un avoir de la plateforme, en tout ou en
              partie, et ses crédits sortent du solde.
            </p>
            <details class="disclosure" id="invoice">
              <summary>Enregistrer une facture</summary>
              <ActionForm
                action={`${base}/invoices`}
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="inline"
              >
                <label>
                  N° de facture
                  <input
                    name="number"
                    required
                    maxlength={64}
                    placeholder="F-2030-0001"
                  />
                </label>
                <label>
                  Date
                  <input
                    name="issuedOn"
                    type="date"
                    required
                    value={props.today}
                  />
                </label>
                <label>
                  Montant (€)
                  <input
                    name="amount"
                    required
                    inputmode="decimal"
                    placeholder="100,00"
                  />
                </label>
                <label>
                  Crédits accordés
                  <input
                    name="credits"
                    required
                    inputmode="decimal"
                    placeholder="200"
                  />
                </label>
                <button type="submit">Enregistrer la facture</button>
              </ActionForm>
            </details>
          </Panel>

          <div class="cols">
            <Panel title="Apps">
              {client.apps.length === 0 ? (
                <p class="empty">
                  Aucune app : les copies signalées par une app ne sont débitées
                  qu'une fois l'app rattachée au client.
                </p>
              ) : (
                <table>
                  <tbody>
                    {client.apps.map((app) => (
                      <tr>
                        <td>
                          <code>{app}</code>
                        </td>
                        <td class="actions">
                          <ActionForm
                            action={`${base}/apps/detach`}
                            csrfToken={session.csrfToken}
                            needsRecentCheck
                            confirm={`Détacher ${app} ? Ses prochaines copies attendront un client.`}
                          >
                            <input type="hidden" name="app" value={app} />
                            <button type="submit" class="danger small">
                              Détacher
                            </button>
                          </ActionForm>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {props.freeApps !== null && props.freeApps.length === 0 ? (
                <p class="panel-note hint">
                  Toutes les apps qui ont une clé active sont rattachées à un
                  client. Créez la clé d'une nouvelle app dans « Clés d'app ».
                </p>
              ) : (
                <ActionForm
                  action={`${base}/apps`}
                  csrfToken={session.csrfToken}
                  needsRecentCheck
                  class="inline panel-body"
                >
                  {props.freeApps === null ? (
                    <label>
                      App
                      <input
                        name="app"
                        required
                        pattern="[a-z0-9][a-z0-9\-]{0,62}"
                        placeholder="sample-app-prod"
                      />
                    </label>
                  ) : (
                    <label>
                      App
                      <select name="app" required>
                        {props.freeApps.map((app) => (
                          <option value={app}>{app}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <button type="submit">Rattacher l'app</button>
                </ActionForm>
              )}
            </Panel>

            <Panel title="Tarif">
              {price === undefined ? (
                <p class="notice notice-warn">
                  Aucun tarif : les copies de ce client ne peuvent pas être
                  débitées.
                </p>
              ) : (
                <p class="panel-note">
                  Depuis le {formatDateTime(price.fromAt)} : coût réel{" "}
                  <strong>
                    {formatMultiple(price.costMultipleThousandths)}
                  </strong>
                  , un crédit à{" "}
                  <strong>{formatEuros(price.creditPriceMicroEur)}</strong>.
                </p>
              )}
              {props.prices.length > 1 && (
                <details class="disclosure">
                  <summary>Versions précédentes</summary>
                  <table>
                    <thead>
                      <tr>
                        <th>Depuis le</th>
                        <th class="num">Multiple</th>
                        <th class="num">Prix du crédit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {props.prices.slice(1).map((p) => (
                        <tr>
                          <td>{formatDateTime(p.fromAt)}</td>
                          <td class="num">
                            {formatMultiple(p.costMultipleThousandths)}
                          </td>
                          <td class="num">
                            {formatEuros(p.creditPriceMicroEur)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
              <details class="disclosure" open={props.priceForm != null}>
                <summary>Nouveau tarif</summary>
                <ActionForm
                  action={`${base}/prices`}
                  csrfToken={session.csrfToken}
                  needsRecentCheck
                  class="inline"
                >
                  <label>
                    Multiple du coût réel
                    <input
                      name="costMultiple"
                      required
                      inputmode="decimal"
                      value={props.priceForm?.costMultiple}
                      placeholder={
                        price === undefined
                          ? "2,5"
                          : formatMultiple(price.costMultipleThousandths).slice(
                              2,
                            )
                      }
                    />
                  </label>
                  <label>
                    Prix d'un crédit (€)
                    <input
                      name="creditPrice"
                      required
                      inputmode="decimal"
                      value={props.priceForm?.creditPrice}
                      placeholder={
                        price === undefined
                          ? "0,50"
                          : formatEuros(price.creditPriceMicroEur).slice(0, -2)
                      }
                    />
                  </label>
                  <button type="submit">Nouveau tarif</button>
                  <p class="hint">
                    Il s'applique aux copies signalées à partir de maintenant ;
                    les débits déjà faits gardent leur tarif.
                  </p>
                </ActionForm>
              </details>
            </Panel>
          </div>

          <Panel title="Ajustement et avoirs">
            <details class="disclosure" id="adjust">
              <summary>Ajuster le solde</summary>
              <ActionForm
                action={`${base}/adjustments`}
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="inline"
              >
                <input
                  type="hidden"
                  name="idempotencyKey"
                  value={props.adjustmentKey}
                />
                <label>
                  Crédits (+ ou −)
                  <input
                    name="credits"
                    required
                    inputmode="decimal"
                    placeholder="-2,50"
                  />
                </label>
                <label class="wide">
                  Note (obligatoire)
                  <input name="note" required maxlength={500} />
                </label>
                <button type="submit">Ajuster le solde</button>
                <p class="hint">
                  Un solde qui passe sous le seuil d'alerte ou à zéro envoie un
                  mail au client, en copie à vous ; un solde négatif est demandé
                  en confirmation.
                </p>
              </ActionForm>
            </details>
            {props.adjustments.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>Ajustement du</th>
                    <th class="num">Crédits</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {props.adjustments.map((adjustment) => (
                    <tr>
                      <td class="mono">
                        {formatDateTime(adjustment.recordedAt)}
                      </td>
                      <td class="num">
                        <Credits hundredths={adjustment.hundredths} signed />
                      </td>
                      <td class="wrap">{adjustment.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {props.creditNotes.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>Avoir</th>
                    <th>Date</th>
                    <th class="num">Montant</th>
                    <th class="num">Crédits retirés</th>
                    <th>Facture annulée</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {props.creditNotes.map((note) => (
                    <tr>
                      <td>
                        <code>{note.number}</code>
                      </td>
                      <td class="mono">{formatDay(note.issuedOn)}</td>
                      <td class="num">{formatCents(note.amountCents)}</td>
                      <td class="num">
                        {formatCredits(note.creditsHundredths)}
                      </td>
                      <td>
                        {note.invoiceNumber === null ? (
                          <span class="dim">aucune</span>
                        ) : (
                          <code>{note.invoiceNumber}</code>
                        )}
                      </td>
                      <td class="wrap">{note.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <details class="disclosure">
              <summary>Enregistrer un avoir</summary>
              <p class="hint">
                Un avoir émis dans la plateforme de facturation : des crédits
                remboursés en argent (fin de contrat), ou une facture annulée en
                tout ou en partie. Ses crédits sortent du solde. Pour rendre le
                débit d'une copie, utilisez « Rembourser » dans le registre.
              </p>
              <ActionForm
                action={`${base}/credit-notes`}
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="inline"
              >
                <label>
                  N° d'avoir
                  <input name="number" required maxlength={64} />
                </label>
                <label>
                  Date
                  <input
                    name="issuedOn"
                    type="date"
                    required
                    value={props.today}
                  />
                </label>
                <label>
                  Montant (€)
                  <input name="amount" required inputmode="decimal" />
                </label>
                <label>
                  Crédits retirés
                  <input name="credits" required inputmode="decimal" />
                </label>
                <label>
                  Facture annulée
                  <select name="invoiceId">
                    <option value="">aucune : crédits remboursés</option>
                    {props.invoices
                      .filter((i) => !invoiceCancelled(i))
                      .map((i) => (
                        <option value={String(i.id)}>{i.number}</option>
                      ))}
                  </select>
                </label>
                <label class="wide">
                  Note (obligatoire)
                  <input name="note" required maxlength={500} />
                </label>
                <button type="submit">Enregistrer l'avoir</button>
              </ActionForm>
            </details>
          </Panel>

          <Panel title="Relances et alertes">
            {props.reminders.length === 0 ? (
              <p class="empty">Aucune.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Créée le</th>
                    <th>Objet</th>
                    <th>Envoyée</th>
                  </tr>
                </thead>
                <tbody>
                  {props.reminders.map((reminder) => (
                    <tr>
                      <td class="mono">{formatDateTime(reminder.createdAt)}</td>
                      <td>
                        {REMINDER_LABELS[reminder.kind]}
                        {reminder.invoiceNumber !== null && (
                          <>
                            {" "}
                            <code>{reminder.invoiceNumber}</code>
                          </>
                        )}
                        {reminder.balanceHundredths !== null &&
                          ` (${formatCreditsOf(reminder.balanceHundredths)})`}
                      </td>
                      <td>
                        {reminder.withdrawn ? (
                          <span class="badge badge-muted">
                            retirée : facture payée ou annulée avant l'envoi
                          </span>
                        ) : reminder.sentAt === null ? (
                          <span class="badge badge-warn">
                            en attente
                            {reminder.attempts > 0 &&
                              `, ${formatCountOf(reminder.attempts, "échec", "échecs")}`}
                          </span>
                        ) : (
                          formatDateTime(reminder.sentAt)
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <details class="panel disclosure">
            <summary>Coordonnées</summary>
            <div class="panel-body">
              <p class="hint">{RECENT_HINT}</p>
              <ActionForm
                action={base}
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="inline"
              >
                <ClientFields
                  client={client}
                  thresholdFloorHundredths={props.thresholdFloorHundredths}
                />
                <label class="checkbox">
                  <input
                    type="checkbox"
                    name="active"
                    value="yes"
                    checked={client.active}
                  />
                  Actif
                </label>
                <button type="submit" class="secondary">
                  Enregistrer
                </button>
              </ActionForm>
            </div>
          </details>
        </div>
      </div>
    </Page>
  );
}

const MOVEMENT_LABELS: Record<MovementKind, string> = {
  grant: "Facture",
  debit: "Copie",
  refund: "Remboursement",
  adjustment: "Ajustement",
  credit_note: "Avoir",
};

function MovementDetail(props: { movement: Movement }) {
  const m = props.movement;
  return (
    <>
      {m.invoiceNumber !== null && <code>{m.invoiceNumber}</code>}
      {m.creditNoteNumber !== null && <code>{m.creditNoteNumber}</code>}
      {m.copyRef !== null && (
        <span class="detail">
          <code>{m.app}</code>{" "}
          <code title={`tentative ${m.attemptRef ?? ""}`}>{m.copyRef}</code>
          {m.kind === "debit" && `, signalée le ${formatDateTime(m.at)}`}
        </span>
      )}
      {m.note !== null && <div class="hint">{m.note}</div>}
    </>
  );
}

export function LedgerView(props: {
  session: PageSession;
  client: ClientRecord;
  balanceHundredths: number;
  movements: readonly Movement[];
  notice?: Notice | null;
}) {
  const { client, session } = props;
  const oldest = props.movements.at(-1);
  return (
    <Page
      title="Registre"
      screen="clients"
      clientId={client.id}
      crumbs={[
        { href: "/clients", label: "Clients" },
        { href: `/clients/${client.id}`, label: client.name },
      ]}
      session={session}
      notice={props.notice}
      actions={<ClientTabs client={client} current="ledger" />}
    >
      <Panel
        title="Mouvements"
        meta={
          <span>
            solde{" "}
            <strong class="num">
              <Credits hundredths={props.balanceHundredths} />
            </strong>{" "}
            crédits
          </span>
        }
      >
        <p class="panel-note hint">
          Le solde est la somme de tous les mouvements. Aucun mouvement ne se
          modifie ni ne s'efface : une erreur se corrige par un nouveau
          mouvement.
        </p>
        {props.movements.length === 0 ? (
          <p class="empty">Aucun mouvement.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th class="num">N°</th>
                <th>Inscrit le</th>
                <th>Type</th>
                <th>Détail</th>
                <th class="num">Crédits</th>
                <th class="num">Solde après</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.movements.map((m) => (
                <tr
                  id={`movement-${m.id}`}
                  class={m.refunded ? "muted" : undefined}
                >
                  <td class="num">{m.id}</td>
                  <td class="mono">{formatDateTime(m.recordedAt)}</td>
                  <td>
                    {MOVEMENT_LABELS[m.kind]}
                    {m.refunded && " (remboursée)"}
                  </td>
                  <td class="wrap">
                    <MovementDetail movement={m} />
                  </td>
                  <td class="num">
                    <Credits hundredths={m.hundredths} signed />
                  </td>
                  <td class="num">{formatCredits(m.balanceAfter)}</td>
                  <td class="actions">
                    {m.kind === "debit" && !m.refunded && (
                      <details>
                        <summary>Rembourser</summary>
                        <ActionForm
                          action={`/clients/${client.id}/refunds`}
                          csrfToken={session.csrfToken}
                          needsRecentCheck
                          class="inline"
                        >
                          <input
                            type="hidden"
                            name="movementId"
                            value={String(m.id)}
                          />
                          <input
                            name="note"
                            required
                            maxlength={500}
                            placeholder="Pourquoi (obligatoire)"
                          />
                          <button type="submit" class="danger small">
                            Rendre {formatCreditsOf(-m.hundredths)}
                          </button>
                        </ActionForm>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {oldest !== undefined && props.movements.length >= 200 && (
          <p class="panel-foot">
            <a href={`/clients/${client.id}/ledger?before=${oldest.id}`}>
              Mouvements plus anciens
            </a>
          </p>
        )}
      </Panel>
    </Page>
  );
}

export function StatementView(props: {
  session: PageSession;
  client: ClientRecord;
  month: string;
  months: readonly string[];
  lines: readonly StatementLine[];
  margin: MonthMargin | null;
}) {
  const { client, session } = props;
  const kept = props.lines.filter((line) => !line.refunded);
  const total = (pick: (line: StatementLine) => number) =>
    kept.reduce((sum, line) => sum + pick(line), 0);
  return (
    <Page
      title={`Relevé de ${monthLabel(props.month)}`}
      screen="clients"
      clientId={client.id}
      crumbs={[
        { href: "/clients", label: "Clients" },
        { href: `/clients/${client.id}`, label: client.name },
      ]}
      session={session}
      actions={<ClientTabs client={client} current="statement" />}
    >
      <section class="kpis kpis-4" aria-label="Chiffres du relevé">
        <Kpi label="Copies débitées" value={String(kept.length)} />
        <Kpi
          label="Crédits débités"
          value={formatCredits(props.margin?.debitedHundredths ?? 0)}
        />
        <Kpi
          label="Valeur des crédits débités (€)"
          value={formatEuros(props.margin?.valueMicroEur ?? 0)}
        />
        <Kpi
          label="Marge (€)"
          value={
            props.margin?.marginMicroEur == null
              ? "—"
              : formatEuros(props.margin.marginMicroEur)
          }
          tone={(props.margin?.marginMicroEur ?? 0) < 0 ? "error" : undefined}
        />
      </section>
      <Panel
        title="Copies débitées"
        meta={
          <>
            <MonthTabs
              action={`/clients/${client.id}/statement`}
              month={props.month}
              months={props.months}
            />
            <a
              class="button secondary small"
              href={`/clients/${client.id}/statement/export?month=${props.month}`}
            >
              Exporter (CSV pour tableur)
            </a>
          </>
        }
      >
        {props.margin !== null && (
          <p class="panel-note hint">
            Coût réel du mois : {formatUsd(props.margin.realCostMicroUsd)} USD,{" "}
            {props.margin.realCostMicroEur === null
              ? "sans taux en vigueur"
              : formatEuros(props.margin.realCostMicroEur)}{" "}
            (tous les appels des apps du client, tentatives en échec et appels
            internes compris). Une copie n'est débitée que pour sa dernière
            tentative.
          </p>
        )}
        {props.lines.length === 0 ? (
          <p class="empty">Aucune copie débitée ce mois-ci.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Signalée le</th>
                <th>Copie et app</th>
                <th class="num">Appels</th>
                <th class="num">Coût (USD)</th>
                <th class="num">Coût (€)</th>
                <th class="num">Crédits</th>
                <th class="num">Valeur (€)</th>
              </tr>
            </thead>
            <tbody>
              {props.lines.map((line) => (
                <tr class={line.refunded ? "muted" : undefined}>
                  <td class="mono">{formatDateTime(line.at)}</td>
                  <td class="wrap">
                    <code title={`tentative ${line.attemptRef}`}>
                      {line.copyRef}
                    </code>{" "}
                    <code class="dim">{line.app}</code>
                    {line.refunded && " (remboursée)"}
                  </td>
                  <td class="num">
                    {line.calls}
                    {line.callsWithUnknownCost > 0 && (
                      <span
                        class="flag"
                        title="Appels sans coût connu : non comptés"
                      >
                        {" "}
                        ({line.callsWithUnknownCost} sans coût connu)
                      </span>
                    )}
                  </td>
                  <td class="num">{formatUsd(line.costMicroUsd)}</td>
                  <td class="num">{formatEuros(line.costMicroEur)}</td>
                  <td class="num">{formatCredits(line.debitedHundredths)}</td>
                  <td class="num">{formatEuros(line.valueMicroEur)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colspan={3}>Total (hors copies remboursées)</th>
                <td class="num">{formatUsd(total((l) => l.costMicroUsd))}</td>
                <td class="num">{formatEuros(total((l) => l.costMicroEur))}</td>
                <td class="num">
                  {formatCredits(total((l) => l.debitedHundredths))}
                </td>
                <td class="num">
                  {formatEuros(total((l) => l.valueMicroEur))}
                </td>
              </tr>
            </tfoot>
          </table>
        )}
      </Panel>
    </Page>
  );
}

export function SettingsView(props: {
  session: PageSession;
  rates: readonly ExchangeRate[];
  mailer: string | null;
  operatorEmail: string | null;
  /** The name that signs the mails to clients; null when not set. */
  operatorName: string | null;
  notice?: Notice | null;
}) {
  const { session } = props;
  const [current, ...older] = props.rates;
  return (
    <Page
      title="Réglages"
      screen="settings"
      session={session}
      notice={props.notice}
    >
      <p class="hint">
        {RECENT_HINT} Heures affichées dans le fuseau{" "}
        <code>{displayTimeZoneName()}</code> (<code>OPERATOR_TIME_ZONE</code>) ;
        les mois de consommation et des relevés restent des mois UTC.
      </p>
      <div class="cols">
        <Panel title="Taux USD → EUR">
          <p class="panel-note hint">
            Les fournisseurs facturent en dollars ; le taux convertit le coût
            réel des copies en euros. Il est fixé à la main et s'applique aux
            copies signalées après lui ; les débits déjà faits gardent leur
            taux.
          </p>
          {current === undefined ? (
            <p class="notice notice-warn">
              Aucun taux : aucune copie ne peut être débitée.
            </p>
          ) : (
            <p class="panel-note">
              En vigueur depuis le {formatDateTime(current.fromAt)} :{" "}
              <strong>1 USD = {formatRate(current.microEurPerUsd)} €</strong>.
            </p>
          )}
          {older.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Depuis le</th>
                  <th class="num">1 USD en €</th>
                </tr>
              </thead>
              <tbody>
                {older.map((rate) => (
                  <tr class="muted">
                    <td class="mono">{formatDateTime(rate.fromAt)}</td>
                    <td class="num">{formatRate(rate.microEurPerUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ActionForm
            action="/settings/exchange-rates"
            csrfToken={session.csrfToken}
            needsRecentCheck
            class="inline panel-body"
          >
            <label>
              1 USD en € (six décimales au plus)
              <input
                name="rate"
                required
                inputmode="decimal"
                placeholder="0,90"
              />
            </label>
            <button type="submit">Nouveau taux</button>
          </ActionForm>
        </Panel>

        <Panel title="Opérateur">
          <p class="panel-note hint">
            Votre nom ou celui de votre structure signe les relances et les
            alertes envoyées aux clients, après « Cordialement, ».
          </p>
          {props.operatorName === null && (
            <p class="notice notice-warn">
              Aucun nom : les mails aux clients finissent sans signature.
            </p>
          )}
          <ActionForm
            action="/settings/operator"
            csrfToken={session.csrfToken}
            needsRecentCheck
            class="inline panel-body"
          >
            <label class="wide">
              Nom qui signe les mails
              <input
                name="operatorName"
                maxlength={120}
                value={props.operatorName ?? ""}
                placeholder="Exemple Conseil"
              />
            </label>
            <button type="submit">Enregistrer</button>
          </ActionForm>
        </Panel>

        <Panel title="Envoi des mails">
          {props.mailer === null ? (
            <p class="notice notice-warn">
              Aucun serveur SMTP : les relances attendent dans la file. Réglez{" "}
              <code>SMTP_HOST</code>, <code>MAIL_FROM</code> et{" "}
              <code>OPERATOR_EMAIL</code> dans l'environnement de l'admin, puis
              redémarrez-le.
            </p>
          ) : (
            <>
              <p class="panel-note">
                Serveur : <code>{props.mailer}</code>. Chaque relance part au
                mail de facturation du client, en copie à{" "}
                <code>{props.operatorEmail}</code>.
              </p>
              <ActionForm
                action="/settings/test-mail"
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="panel-body"
              >
                <button type="submit" class="secondary">
                  Envoyer un mail de test
                </button>
              </ActionForm>
            </>
          )}
        </Panel>
      </div>
    </Page>
  );
}

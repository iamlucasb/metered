/** @jsxImportSource hono/jsx */

import {
  type AppKeyListing,
  type AppSigningKeyListing,
  INTERNAL_USAGE_REF,
  type NewAppKey,
} from "@iamlucasb/metered-protocol";
import type { Child } from "hono/jsx";
import type { BalanceProjection } from "../billing/balance-projection";
import type { ClientStateStatus } from "../billing/client-states";
import type { ClientPrice, ClientRecord } from "../billing/clients";
import type {
  BalanceDay,
  ClientMonthTotal,
  CreditNote,
  Invoice,
  Movement,
  MovementKind,
  StatementLine,
  WaitingDebits,
} from "../billing/ledger";
import type { MonthMargin } from "../billing/margin";
import {
  appReady,
  type ClientStanding,
  type ReadinessItem,
  type ReadinessKey,
} from "../billing/readiness";
import type { ReminderKind, ReminderListing } from "../billing/reminders";
import {
  type Confirmation,
  ConfirmationPanel,
  Credits,
  WaitingNotice,
} from "./billing-views";
import { TrendChart } from "./charts";
import {
  dayIn,
  formatCents,
  formatCountOf,
  formatCreditPrice,
  formatCredits,
  formatCreditsOf,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatRate,
  formatUsd,
  monthLabel,
  monthName,
  shortMonthLabel,
} from "./format";
import {
  ActionForm,
  Dialog,
  DialogButton,
  Help,
  type Notice,
  Page,
  type PageSession,
  Panel,
  StandingBadge,
} from "./layout";
import {
  type KeyLimitsFields,
  KeyLimitsPanel,
  keyLimitsNotice,
  NewKeyOnce,
} from "./operation-views";
import { Kpi, MonthTabs } from "./usage-views";

// A client's pages (ADR 0018, ADR 0020), in French: its data, its apps and
// their keys, its settings and its invoicing, one tab each. Credits in
// hundredths, euros in micro-euros or cents, shown with two decimals; every
// change needs a recent passkey check.

const REMINDER_LABELS: Record<ReminderKind, string> = {
  invoice_30: "Facture impayée à 30 jours",
  invoice_45: "Facture impayée à 45 jours",
  invoice_60: "Facture impayée à 60 jours",
  low_balance: "Solde sous le seuil",
  threshold_reached: "Seuil de blocage atteint",
  credits_restored: "Crédits rétablis",
  zero_balance: "Solde épuisé",
};

/** The tabs of a client's page. */
export type ClientTab =
  | "overview"
  | "apps"
  | "settings"
  | "billing"
  | "statement";

/** Where each tab of a client's page is. */
export function clientTabPath(clientId: number, tab: ClientTab): string {
  const base = `/clients/${clientId}`;
  return tab === "overview" ? base : `${base}/${tab}`;
}

const TAB_LABELS: Record<ClientTab, string> = {
  overview: "Vue d'ensemble",
  apps: "Apps",
  settings: "Paramètres",
  billing: "Facturation",
  statement: "Relevés",
};

function ClientTabs(props: { clientId: number; current: ClientTab | null }) {
  return (
    <nav class="tabs" aria-label="Onglets du client">
      {(Object.keys(TAB_LABELS) as ClientTab[]).map((tab) => (
        <a
          href={clientTabPath(props.clientId, tab)}
          aria-current={tab === props.current ? "page" : undefined}
        >
          {TAB_LABELS[tab]}
        </a>
      ))}
    </nav>
  );
}

/** A page of a client: its name, its tabs, then the tab's content. */
function ClientPage(props: {
  session: PageSession;
  client: ClientRecord;
  tab: ClientTab | null;
  /** A page under a tab, such as the ledger: its title. */
  title?: string;
  notice?: Notice | null | undefined;
  children?: Child;
}) {
  const { client } = props;
  return (
    <Page
      title={props.title ?? client.name}
      screen="clients"
      clientId={client.id}
      crumbs={[
        { href: "/clients", label: "Clients" },
        ...(props.title === undefined
          ? []
          : [{ href: `/clients/${client.id}`, label: client.name }]),
      ]}
      session={props.session}
      notice={props.notice}
      actions={<ClientTabs clientId={client.id} current={props.tab} />}
    >
      {props.children}
    </Page>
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
    case "blocked":
      return "Sous le seuil de blocage : appels refusés.";
    case "no_consumption":
      return "Aucune consommation sur 30 jours.";
    case "threshold_on":
      return `Seuil de blocage vers le ${formatDay(projection.day)}, à ${formatCreditsOf(Math.round(projection.consumedHundredths / 30))} par jour.`;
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
  /** Where the projection heads: the client's blocking threshold. */
  blockingThresholdHundredths: number;
}) {
  const threshold = props.blockingThresholdHundredths;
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
  if (p.kind === "threshold_on") {
    const toThreshold = daysBetween(props.today, p.day);
    if (toThreshold <= PROJECTION_DAYS) {
      projection = { index: historyDays - 1 + toThreshold, value: threshold };
      label = `seuil vers le ${formatDay(p.day).slice(0, 5)}`;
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
            {p.kind === "threshold_on" && (
              <tr>
                <td>{formatDay(p.day)} (projection : seuil de blocage)</td>
                <td class="num">{formatCredits(threshold)}</td>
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
    <span class="badge badge-warn">
      à payer
      {invoice.cancelledCents > 0 &&
        ` : reste ${formatCents(invoice.dueCents)}`}
    </span>
  );
}

/**
 * The actions on an invoice still due: mark it paid, or cancel it, by the
 * one credit note dialog of the tab (ADR 0029).
 */
function InvoiceActions(props: {
  invoice: Invoice;
  /** The invoice's path: `/paid` follows it. */
  action: string;
  csrfToken: string;
  today: string;
}) {
  const { invoice } = props;
  if (invoice.dueCents <= 0) return null;
  const paid = `paid-${invoice.id}`;
  return (
    <>
      <DialogButton dialog={paid} class="secondary small">
        Marquer payée
      </DialogButton>{" "}
      <DialogButton dialog={CREDIT_NOTE_DIALOG} class="secondary small">
        Annuler par un avoir
      </DialogButton>
      <Dialog id={paid} title={`Facture ${invoice.number} payée`}>
        <ActionForm
          action={`${props.action}/paid`}
          csrfToken={props.csrfToken}
          needsRecentCheck
          class="stack"
        >
          <label>
            Payée le
            <input name="paidOn" type="date" required value={props.today} />
          </label>
          <button type="submit">Marquer payée</button>
        </ActionForm>
      </Dialog>
    </>
  );
}

/** The one dialog that records a credit note, an invoice's or not. */
const CREDIT_NOTE_DIALOG = "new-credit-note";

/**
 * The gateway refuses the client's state (ADR 0031): why, and the way out.
 * Nothing for the other states, which « Ce qui manque » names.
 */
function ClientStateRefusal(props: {
  status: ClientStateStatus;
  clientId: number;
  csrfToken: string;
}) {
  const { status } = props;
  switch (status.kind) {
    case "under_floor":
      return (
        <div class="notice notice-error" role="status" id="state-refusal">
          <strong>La passerelle refuse l'état du client</strong> : seuil de
          blocage sous son plancher.{" "}
          <a href={clientTabPath(props.clientId, "settings")}>
            Corrigez le seuil
          </a>
          .
        </div>
      );
    case "needs_restart":
      return (
        <div class="notice notice-error" role="status" id="state-refusal">
          <strong>La passerelle est en avance sur l'admin</strong> (sauvegarde
          restaurée ?) : vérifiez les soldes (runbook) avant de reprendre.
          <ActionForm
            action="/client-states/restart"
            csrfToken={props.csrfToken}
            needsRecentCheck
            confirm="Renvoyer l'état de tous les clients à la passerelle ? Celui de l'admin remplacera le sien."
            class="inline"
          >
            <button type="submit" class="danger">
              Reprendre au-dessus de la passerelle
            </button>
          </ActionForm>
        </div>
      );
    default:
      return null;
  }
}

/** What a readiness item says, and where to fix it when it is not ok. */
function readinessLine(
  item: ReadinessItem,
  clientId: number,
  stateStatus: ClientStateStatus,
): { text: string; fix: { href: string; label: string } | null } {
  const tab = (name: ClientTab) => clientTabPath(clientId, name);
  const texts: Record<
    ReadinessKey,
    () => { text: string; fix: { href: string; label: string } | null }
  > = {
    exchange_rate: () =>
      item.status === "ok"
        ? { text: "Taux USD → EUR en vigueur.", fix: null }
        : {
            text: "Aucun taux USD → EUR.",
            fix: { href: "/settings", label: "Fixer le taux" },
          },
    tariff: () =>
      item.status === "ok"
        ? { text: "Tarif fixé.", fix: null }
        : {
            text: "Aucun tarif.",
            fix: { href: tab("settings"), label: "Fixer le tarif" },
          },
    app: () =>
      item.status === "ok"
        ? {
            text: "Une app a ses deux clés.",
            fix: null,
          }
        : item.status === "unknown"
          ? {
              text: "Passerelle injoignable : clés des apps inconnues.",
              fix: null,
            }
          : {
              text: "Aucune app avec clé d'app et clé de signature.",
              fix: { href: tab("apps"), label: "Régler les apps" },
            },
    gateway_state: () =>
      stateStatus.kind === "confirmed"
        ? {
            text: "À jour sur la passerelle.",
            fix: null,
          }
        : stateStatus.kind === "pending"
          ? {
              text: "En attente de la passerelle (30 s au plus).",
              fix: null,
            }
          : stateStatus.kind === "unpriced"
            ? {
                text: "Rien d'envoyé à la passerelle : tarif et taux manquent.",
                fix: null,
              }
            : {
                text: "La passerelle refuse l'état du client.",
                fix: { href: "#state-refusal", label: "Pourquoi" },
              },
    balance: () =>
      item.status === "ok"
        ? { text: "Solde au-dessus du seuil de blocage.", fix: null }
        : {
            text: "Solde sous le seuil de blocage : appels refusés.",
            fix: { href: `${tab("billing")}#invoices`, label: "Créditer" },
          },
  };
  return texts[item.key]();
}

const READINESS_MARKS: Record<ReadinessItem["status"], string> = {
  ok: "✓",
  missing: "✗",
  pending: "…",
  unknown: "?",
};

/**
 * « Ce qui manque »: what the client lacks to make calls, each item with
 * where to fix it; one green line once nothing does.
 */
function ReadinessBanner(props: {
  items: readonly ReadinessItem[];
  clientId: number;
  stateStatus: ClientStateStatus;
}) {
  const lines = props.items.map((item) => ({
    item,
    ...readinessLine(item, props.clientId, props.stateStatus),
  }));
  if (props.items.every((item) => item.status === "ok")) {
    return (
      <p class="notice notice-success readiness" role="status">
        <strong>Prêt : rien ne manque.</strong>{" "}
        {lines.find((line) => line.item.key === "gateway_state")?.text}
      </p>
    );
  }
  return (
    <section class="notice notice-warn readiness" role="status">
      <strong>Ce qui manque</strong>
      <ul class="checklist">
        {lines.map((line) => (
          <li class={`check-${line.item.status}`}>
            <span class="check-mark" aria-hidden="true">
              {READINESS_MARKS[line.item.status]}
            </span>{" "}
            {line.text}
            {line.fix !== null && (
              <>
                {" "}
                <a href={line.fix.href}>{line.fix.label}</a>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A debit's copy ref, or « Appels hors copie » for the calls of no copy
 * (ADR 0039); a copy never reported says so.
 */
function CopyLabel(props: { copyRef: string; attemptRef?: string | null }) {
  if (props.copyRef === INTERNAL_USAGE_REF) return <>Appels hors copie</>;
  if (props.attemptRef === undefined) return <code>{props.copyRef}</code>;
  return (
    <>
      <code
        title={
          props.attemptRef === null
            ? undefined
            : `tentative ${props.attemptRef}`
        }
      >
        {props.copyRef}
      </code>
      {props.attemptRef === null && <span class="dim"> (non signalée)</span>}
    </>
  );
}

const MOVEMENT_LABELS: Record<MovementKind, string> = {
  grant: "Facture",
  debit: "Débit",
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
          <code>{m.app}</code> <CopyLabel copyRef={m.copyRef} />
          {m.kind === "debit" &&
            (m.attemptRef === null
              ? `, appels finis le ${formatDateTime(m.at)}`
              : `, signalée le ${formatDateTime(m.at)}`)}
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
    <ClientPage
      title="Historique des crédits"
      client={client}
      tab="statement"
      session={session}
      notice={props.notice}
    >
      <Panel
        title="Mouvements"
        help={
          <>
            Un mouvement ne s'efface pas : une erreur se corrige par un nouveau
            mouvement.
          </>
        }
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
                      <>
                        <DialogButton
                          dialog={`refund-${m.id}`}
                          class="secondary small"
                        >
                          Rembourser
                        </DialogButton>
                        <Dialog
                          id={`refund-${m.id}`}
                          title={`Rembourser ce débit (mouvement n° ${m.id})`}
                        >
                          <ActionForm
                            action={`/clients/${client.id}/refunds`}
                            csrfToken={session.csrfToken}
                            needsRecentCheck
                            class="stack"
                          >
                            <input
                              type="hidden"
                              name="movementId"
                              value={String(m.id)}
                            />
                            <label>
                              Pourquoi (obligatoire)
                              <input name="note" required maxlength={500} />
                            </label>
                            <button type="submit" class="danger">
                              Rendre {formatCreditsOf(-m.hundredths)}
                            </button>
                          </ActionForm>
                        </Dialog>
                      </>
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
    </ClientPage>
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
  const copies = kept.filter((line) => line.kind === "copy").length;
  return (
    <ClientPage
      title={`Relevé de ${monthLabel(props.month)}`}
      client={client}
      tab="statement"
      session={session}
    >
      <section class="kpis kpis-4" aria-label="Chiffres du relevé">
        <Kpi label="Copies débitées" value={String(copies)} />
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
        title="Débits du mois"
        help={
          <>
            Chaque appel réussi est débité à la synchronisation qui suit sa fin,
            quelle que soit la tentative : une copie débitée en plusieurs fois
            tient sur une ligne ; les appels hors copie, sur une ligne par
            synchronisation. Les appels en échec ne sont jamais débités. Coût
            réel du mois : tous les appels des apps du client, échecs compris.
          </>
        }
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
              Exporter (CSV)
            </a>
            <a href={`/clients/${client.id}/ledger`}>Historique des crédits</a>
          </>
        }
      >
        {props.margin !== null && (
          <p class="panel-note hint">
            Coût réel du mois : {formatUsd(props.margin.realCostMicroUsd)} USD,{" "}
            {props.margin.realCostMicroEur === null
              ? "sans taux"
              : formatEuros(props.margin.realCostMicroEur)}
            .
          </p>
        )}
        {props.lines.length === 0 ? (
          <p class="empty">Aucun débit ce mois-ci.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Date</th>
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
                    <CopyLabel
                      copyRef={line.copyRef}
                      attemptRef={line.attemptRef}
                    />{" "}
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
                <th colspan={3}>Total (hors débits remboursés)</th>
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
    </ClientPage>
  );
}

/** The client's data: balance, state, what it lacks, its latest copies. */
export function ClientOverviewView(props: {
  session: PageSession;
  client: ClientRecord;
  balanceHundredths: number;
  standing: ClientStanding;
  readiness: readonly ReadinessItem[];
  stateStatus: ClientStateStatus;
  history: readonly BalanceDay[];
  projection: BalanceProjection;
  today: string;
  month: string;
  /** What the client consumed this month; null before any debit. */
  monthTotal: ClientMonthTotal | null;
  /** This month's latest debited copies, newest first. */
  latestCopies: readonly StatementLine[];
  unpaidCents: number;
  waiting: readonly WaitingDebits[];
  notice?: Notice | null;
}) {
  const { client, session } = props;
  const base = clientTabPath(client.id, "overview");
  return (
    <ClientPage
      session={session}
      client={client}
      tab="overview"
      notice={props.notice}
    >
      <ReadinessBanner
        items={props.readiness}
        clientId={client.id}
        stateStatus={props.stateStatus}
      />
      <ClientStateRefusal
        status={props.stateStatus}
        clientId={client.id}
        csrfToken={session.csrfToken}
      />
      <WaitingNotice
        waiting={props.waiting}
        acceptKnownCost={{
          action: `${base}/accept-known-cost`,
          csrfToken: session.csrfToken,
        }}
      />
      <div class="split">
        <aside class="props">
          <p>
            <StandingBadge standing={props.standing} />
          </p>
          <p class="balance num">
            <Credits hundredths={props.balanceHundredths} />
            <small>crédits</small>
          </p>
          <p class="hint">{projectionText(props.projection)}</p>
          <dl>
            <dt>Consommé en {monthName(props.month)}</dt>
            <dd class="num">
              {formatCredits(props.monthTotal?.debitedHundredths ?? 0)} cr.
            </dd>
            <dt>Valeur consommée</dt>
            <dd class="num">
              {formatEuros(props.monthTotal?.valueMicroEur ?? 0)}
            </dd>
            <dt>Impayé</dt>
            <dd class={props.unpaidCents > 0 ? "num warn" : "num"}>
              {formatCents(props.unpaidCents)}
            </dd>
          </dl>
        </aside>
        <div class="split-main">
          <Panel
            title="Solde"
            meta={<span>90 jours, projection sur 30 jours</span>}
          >
            <BalanceChart
              history={props.history}
              projection={props.projection}
              today={props.today}
              createdOn={dayIn(Date.parse(client.createdAt))}
              blockingThresholdHundredths={client.blockingThresholdHundredths}
            />
          </Panel>
          <Panel
            title="Derniers débits"
            meta={
              <>
                <a href={`${base}/statement`}>Relevé mensuel</a>
                <a href={`${base}/ledger`}>Historique des crédits</a>
              </>
            }
          >
            {props.latestCopies.length === 0 ? (
              <p class="empty">Aucun débit en {monthLabel(props.month)}.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Copie et app</th>
                    <th class="num">Crédits</th>
                  </tr>
                </thead>
                <tbody>
                  {props.latestCopies.map((line) => (
                    <tr class={line.refunded ? "muted" : undefined}>
                      <td class="mono">{formatDateTime(line.at)}</td>
                      <td class="wrap">
                        <CopyLabel copyRef={line.copyRef} />{" "}
                        <code class="dim">{line.app}</code>
                        {line.refunded && " (remboursée)"}
                      </td>
                      <td class="num">
                        {formatCredits(line.debitedHundredths)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </div>
      </div>
    </ClientPage>
  );
}

/** An app of the client and its active keys, as the « Apps » tab lists it. */
export type ClientAppKeys = {
  readonly app: string;
  readonly appKeys: readonly AppKeyListing[];
  readonly signingKeys: readonly AppSigningKeyListing[];
};

/** A dialog's id for an app: the app's name is a slug already. */
const appDialog = (kind: string, app: string) => `${kind}-${app}`;

/** One app of the client: its app keys and its signing keys. */
function ClientAppPanel(props: {
  clientId: number;
  keys: ClientAppKeys;
  csrfToken: string;
}) {
  const { app, appKeys, signingKeys } = props.keys;
  const base = clientTabPath(props.clientId, "apps");
  const activeAppKeys = appKeys.filter((key) => key.revokedAt === null);
  const activeSigningKeys = signingKeys.filter((key) => key.revokedAt === null);
  const ready = appReady(app, props.keys);
  const signingDialog = appDialog("signing-key", app);
  return (
    <Panel
      title={app}
      id={`app-${app}`}
      class="app-panel"
      meta={
        <>
          {ready ? (
            <span class="badge badge-ok">prête</span>
          ) : (
            <span class="badge badge-warn">
              {activeAppKeys.length === 0 && activeSigningKeys.length === 0
                ? "sans clés"
                : activeAppKeys.length === 0
                  ? "sans clé d'app"
                  : "sans clé de signature"}
            </span>
          )}
          <ActionForm
            action={`${base}/detach`}
            csrfToken={props.csrfToken}
            needsRecentCheck
            confirm={`Détacher ${app} ? Ses appels d'IA seront refusés aussitôt, jusqu'à ce qu'elle soit rattachée à un client.`}
          >
            <input type="hidden" name="app" value={app} />
            <button type="submit" class="danger small">
              Détacher
            </button>
          </ActionForm>
        </>
      }
    >
      <div class="key-group">
        <h3>Clés d'app</h3>
        {activeAppKeys.length === 0 ? (
          <p class="empty">Aucune clé d'app : l'app ne peut pas appeler.</p>
        ) : (
          <table>
            <tbody>
              {activeAppKeys.map((key) => (
                <tr id={`key-${key.id}`}>
                  <td class="num">n° {key.id}</td>
                  <td class="mono">créée le {formatDateTime(key.createdAt)}</td>
                  <td class="actions">
                    <a
                      class="button secondary small"
                      href={`/clients/${props.clientId}/app-keys/${key.id}/limits`}
                    >
                      Limites
                    </a>
                    <ActionForm
                      action={`/clients/${props.clientId}/app-keys/${key.id}/revoke`}
                      csrfToken={props.csrfToken}
                      needsRecentCheck
                      confirm={`Révoquer la clé n° ${key.id} de ${app} ? Les appels qui la présentent seront refusés aussitôt.`}
                    >
                      <button type="submit" class="danger small">
                        Révoquer
                      </button>
                    </ActionForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <ActionForm
          action={`${base}/${app}/app-keys`}
          csrfToken={props.csrfToken}
          needsRecentCheck
          class="panel-body"
        >
          <button
            type="submit"
            class={activeAppKeys.length === 0 ? undefined : "secondary"}
          >
            Générer une clé d'app
          </button>
        </ActionForm>
      </div>
      <div class="key-group">
        <h3>Clés de signature</h3>
        {activeSigningKeys.length === 0 ? (
          <p class="empty">
            Aucune clé de signature : ses copies ne sont pas signalées.
          </p>
        ) : (
          <table>
            <tbody>
              {activeSigningKeys.map((key) => (
                <tr>
                  <td class="num">n° {key.id}</td>
                  <td>
                    <code class="hash" title={key.publicKey}>
                      …{key.publicKey.slice(-16)}
                    </code>
                  </td>
                  <td class="mono">
                    ajoutée le {formatDateTime(key.createdAt)}
                  </td>
                  <td class="actions">
                    <ActionForm
                      action={`/clients/${props.clientId}/signing-keys/${key.id}/revoke`}
                      csrfToken={props.csrfToken}
                      needsRecentCheck
                      confirm={`Révoquer la clé de signature n° ${key.id} de ${app} ? Ses requêtes signées seront refusées aussitôt.`}
                    >
                      <button type="submit" class="danger small">
                        Révoquer
                      </button>
                    </ActionForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p class="panel-body">
          <DialogButton
            dialog={signingDialog}
            class={activeSigningKeys.length === 0 ? undefined : "secondary"}
          >
            Ajouter une clé de signature
          </DialogButton>
        </p>
        <Dialog id={signingDialog} title={`Clé de signature de ${app}`}>
          <p class="hint">
            L'app crée sa paire de clés, garde la clé privée et vous envoie la
            clé publique. <SigningKeyOrigin id={`signing-key-origin-${app}`} />
          </p>
          <ActionForm
            action={`${base}/${app}/signing-keys`}
            csrfToken={props.csrfToken}
            needsRecentCheck
            class="stack"
          >
            <label>
              Clé publique Ed25519 de l'app (base64url)
              <textarea
                name="publicKey"
                required
                maxlength={120}
                rows={3}
                spellcheck={false}
                autocomplete="off"
              />
            </label>
            <button type="submit">Enregistrer la clé</button>
          </ActionForm>
        </Dialog>
      </div>
    </Panel>
  );
}

/** The environments an app is added for, each its own app: `<name>-prod`. */
export const APP_ENVIRONMENTS = ["prod", "preprod"] as const;

export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

/** The client's apps and their keys, in one place. */
export function ClientAppsView(props: {
  session: PageSession;
  client: ClientRecord;
  /** Each app of the client with its keys; null when the gateway could not be read. */
  apps: readonly ClientAppKeys[] | null;
  /** Base names of the apps with a key and no client, offered when adding one. */
  freeApps: readonly string[];
  /** Keys just created, shown once. */
  newKeys: readonly NewAppKey[];
  notice?: Notice | null;
}) {
  const { client, session } = props;
  return (
    <ClientPage
      session={session}
      client={client}
      tab="apps"
      notice={props.notice}
    >
      {props.newKeys.map((created) => (
        <NewKeyOnce
          created={created}
          limits={`/clients/${client.id}/app-keys/${created.id}/limits`}
          signingKeys={`#app-${created.app}`}
        />
      ))}
      <div class="toolbar">
        <DialogButton dialog="new-app">Ajouter une app</DialogButton>
      </div>
      {props.apps === null && (
        <p class="notice notice-error">
          Passerelle injoignable : clés des apps inconnues. Rechargez la page.
        </p>
      )}
      {client.apps.length === 0 ? (
        <p class="empty">Aucune app.</p>
      ) : (
        props.apps?.map((keys) => (
          <ClientAppPanel
            clientId={client.id}
            keys={keys}
            csrfToken={session.csrfToken}
          />
        ))
      )}
      <Dialog id="new-app" title="Ajouter une app">
        <ActionForm
          action={clientTabPath(client.id, "apps")}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
        >
          <label>
            Nom de l'app
            <input
              name="name"
              required
              pattern="[a-z0-9][a-z0-9\-]{0,54}"
              placeholder="sample-app"
              list="free-apps"
              spellcheck={false}
              autocomplete="off"
              title="Minuscules, chiffres et tirets"
            />
          </label>
          <datalist id="free-apps">
            {props.freeApps.map((app) => (
              <option value={app} />
            ))}
          </datalist>
          <fieldset>
            <legend>Environnements</legend>
            {APP_ENVIRONMENTS.map((environment) => (
              <label class="checkbox">
                <input
                  type="checkbox"
                  name="environments"
                  value={environment}
                  checked
                />
                {environment}
              </label>
            ))}
          </fieldset>
          {APP_ENVIRONMENTS.map((environment) => (
            <label>
              Clé de signature {environment} (facultative)
              <textarea
                name={`signingKey.${environment}`}
                maxlength={120}
                rows={2}
                spellcheck={false}
                autocomplete="off"
              />
            </label>
          ))}
          <p class="hint">
            Chaque environnement devient une app, <code>-prod</code> ou{" "}
            <code>-preprod</code>, rattachée au client, avec sa clé d'app
            (limites par défaut) affichée une fois.{" "}
            <SigningKeyOrigin id="new-app-signing-key" />
          </p>
          <button type="submit">Ajouter</button>
        </ActionForm>
      </Dialog>
    </ClientPage>
  );
}

/** Where an app's signing key comes from, behind a « ? ». */
function SigningKeyOrigin(props: { id: string }) {
  return (
    <Help id={props.id}>
      Une paire Ed25519 par app, faite avec generateRequestSigningKeys du paquet
      protocole de metered (guide des apps) ; la clé publique en base64url. Elle
      peut venir plus tard.
    </Help>
  );
}

/** The settings form as typed: kept when it is refused. */
export type ClientSettingsFields = {
  readonly name: string;
  readonly billingEmail: string;
  readonly notes: string;
  readonly lowBalanceThreshold: string;
  readonly blockingThreshold: string;
  readonly creditPrice: string;
  readonly costMultiple: string;
  readonly active: boolean;
};

/** The settings form of a client as it stands. */
export function clientSettingsFields(
  client: ClientRecord,
  price: ClientPrice | undefined,
): ClientSettingsFields {
  return {
    name: client.name,
    billingEmail: client.billingEmail,
    notes: client.notes,
    lowBalanceThreshold: formatCredits(client.lowBalanceThresholdHundredths),
    blockingThreshold: formatCredits(client.blockingThresholdHundredths),
    creditPrice:
      price === undefined ? "" : formatRate(price.creditPriceMicroEur),
    costMultiple:
      price === undefined
        ? ""
        : formatMultiple(price.costMultipleThousandths).slice(2),
    active: client.active,
  };
}

/** A copy worked through the client's tariff: its cost, credits, euros. */
export type CopyExample = {
  readonly costMicroUsd: number;
  readonly costMicroEur: number;
  readonly debitHundredths: number;
  readonly valueMicroEur: number;
};

/** Tariff, thresholds and contact details, in one form. */
export function ClientSettingsView(props: {
  session: PageSession;
  client: ClientRecord;
  fields: ClientSettingsFields;
  /** A copy at the tariff and rate in force; null without them. */
  example: CopyExample | null;
  /** The lowest blocking threshold allowed, in hundredths. */
  thresholdFloorHundredths: number;
  notice?: Notice | null;
}) {
  const { client, session, fields } = props;
  const base = clientTabPath(client.id, "settings");
  return (
    <ClientPage
      session={session}
      client={client}
      tab="settings"
      notice={props.notice}
    >
      <ActionForm
        action={base}
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="settings-form"
      >
        <Panel
          title="Tarif"
          meta={<a href={`${base}/history`}>Historique</a>}
          help={
            <>
              Un nouveau tarif vaut pour les copies suivantes ; les débits faits
              gardent le leur.
            </>
          }
        >
          <div class="fields">
            <label>
              Prix d'un crédit (€)
              <input
                name="creditPrice"
                inputmode="decimal"
                value={fields.creditPrice}
                placeholder="0,50"
              />
            </label>
            <label>
              Multiple du coût réel
              <input
                name="costMultiple"
                inputmode="decimal"
                value={fields.costMultiple}
                placeholder="2,5"
              />
            </label>
          </div>
          <p class="panel-note hint">
            {props.example === null
              ? "Fixez tarif et taux pour voir un exemple."
              : `Exemple : ${formatEuros(props.example.costMicroUsd).slice(0, -2)} USD (${formatEuros(props.example.costMicroEur)}) → ${formatCreditsOf(props.example.debitHundredths)} → ${formatEuros(props.example.valueMicroEur)}.`}
          </p>
        </Panel>
        <Panel
          title="Seuils"
          help={
            <>
              Alerte : un mail au client et à vous. Blocage : appels refusés ;
              il peut être négatif, jusqu'au plancher.
            </>
          }
        >
          <div class="fields">
            <label>
              Seuil de blocage (crédits, plancher :{" "}
              {formatCredits(props.thresholdFloorHundredths)})
              <input
                name="blockingThreshold"
                required
                inputmode="decimal"
                value={fields.blockingThreshold}
              />
            </label>
            <label>
              Seuil d'alerte (crédits)
              <input
                name="lowBalanceThreshold"
                required
                inputmode="decimal"
                value={fields.lowBalanceThreshold}
              />
            </label>
          </div>
        </Panel>
        <Panel title="Coordonnées">
          <div class="fields">
            <label>
              Nom
              <input name="name" required maxlength={120} value={fields.name} />
            </label>
            <label>
              Mail de contact (relances, alertes)
              <input
                name="billingEmail"
                type="email"
                required
                maxlength={254}
                value={fields.billingEmail}
              />
            </label>
            <label class="wide">
              Notes
              <input name="notes" maxlength={1000} value={fields.notes} />
            </label>
            <label class="checkbox">
              <input
                type="checkbox"
                name="active"
                value="yes"
                checked={fields.active}
              />
              Actif
            </label>
          </div>
        </Panel>
        <div class="toolbar">
          <button type="submit">Enregistrer</button>
        </div>
      </ActionForm>
    </ClientPage>
  );
}

/** Every version of the client's tariff, newest first. */
export function ClientPriceHistoryView(props: {
  session: PageSession;
  client: ClientRecord;
  prices: readonly ClientPrice[];
}) {
  return (
    <ClientPage
      session={props.session}
      client={props.client}
      tab={null}
      title="Historique du tarif"
    >
      <Panel title="Versions du tarif">
        {props.prices.length === 0 ? (
          <p class="empty">Aucun tarif.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Depuis le</th>
                <th class="num">Prix du crédit</th>
                <th class="num">Multiple</th>
              </tr>
            </thead>
            <tbody>
              {props.prices.map((price, index) => (
                <tr class={index === 0 ? undefined : "muted"}>
                  <td class="mono">{formatDateTime(price.fromAt)}</td>
                  <td class="num">
                    {formatCreditPrice(price.creditPriceMicroEur)}
                  </td>
                  <td class="num">
                    {formatMultiple(price.costMultipleThousandths)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </ClientPage>
  );
}

/**
 * Invoices first; adjustments, credit notes and reminders once they have
 * rows; every action a button opening its dialog, the rare ones under
 * « Autre opération ».
 */
export function ClientBillingView(props: {
  session: PageSession;
  client: ClientRecord;
  invoices: readonly Invoice[];
  creditNotes: readonly CreditNote[];
  /** The latest adjustments, newest first. */
  adjustments: readonly Movement[];
  reminders: readonly ReminderListing[];
  /** Whether unpaid invoices are reminded: said in the invoice dialog. */
  invoiceReminders: boolean;
  /** The client's credit price in force, the invoice dialog's default. */
  creditPrice: number | null;
  /** The idempotency key of the adjustment form. */
  adjustmentKey: string;
  today: string;
  /** A change to confirm before it is made, shown first. */
  confirmation?: Confirmation | null;
  notice?: Notice | null;
}) {
  const { client, session } = props;
  const base = clientTabPath(client.id, "overview");
  const back = clientTabPath(client.id, "billing");
  const open = props.invoices.filter((i) => !invoiceCancelled(i));
  return (
    <ClientPage
      session={session}
      client={client}
      tab="billing"
      notice={props.notice}
    >
      {props.confirmation != null && (
        <ConfirmationPanel
          confirmation={props.confirmation}
          csrfToken={session.csrfToken}
          back={back}
        />
      )}
      <div class="toolbar">
        <DialogButton dialog="new-invoice">
          Enregistrer une facture
        </DialogButton>
        <DialogButton dialog="other-operation" class="secondary">
          Autre opération
        </DialogButton>
        <div
          id="other-operation"
          popover="auto"
          class="menu"
          role="menu"
          aria-label="Autre opération"
        >
          <DialogButton dialog="adjust" class="link">
            Ajuster le solde
          </DialogButton>
          <DialogButton dialog={CREDIT_NOTE_DIALOG} class="link">
            Enregistrer un avoir
          </DialogButton>
        </div>
        <a href={`/clients/${client.id}/ledger`}>Historique des crédits</a>
      </div>
      <Panel
        title="Factures"
        id="invoices"
        help={
          <>
            Émises dans votre plateforme de facturation, enregistrées ici :
            elles accordent leurs crédits. Relances à 30, 45 et 60 jours sans
            paiement. Une facture s'annule par un avoir.
          </>
        }
      >
        {props.invoices.length === 0 ? (
          <p class="empty">Aucune facture.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>N°</th>
                <th>Date</th>
                <th class="num">Montant</th>
                <th class="num">Crédits</th>
                <th>État</th>
                <th />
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
                  <td class="actions">
                    <InvoiceActions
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
      </Panel>

      {props.adjustments.length > 0 && (
        <Panel title="Ajustements">
          <table>
            <thead>
              <tr>
                <th>Le</th>
                <th class="num">Crédits</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {props.adjustments.map((adjustment) => (
                <tr>
                  <td class="mono">{formatDateTime(adjustment.recordedAt)}</td>
                  <td class="num">
                    <Credits hundredths={adjustment.hundredths} signed />
                  </td>
                  <td class="wrap">{adjustment.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {props.creditNotes.length > 0 && (
        <Panel title="Avoirs">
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
                  <td class="num">{formatCredits(note.creditsHundredths)}</td>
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
        </Panel>
      )}

      {props.reminders.length > 0 && (
        <Panel title="Relances et alertes">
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
                      <span
                        class="badge badge-muted"
                        title="Non envoyée : facture payée ou annulée, ou relances désactivées"
                      >
                        retirée
                      </span>
                    ) : reminder.sentAt === null ? (
                      <span class="badge badge-warn">
                        en attente
                        {reminder.attempts > 0 &&
                          `, ${formatCountOf(reminder.attempts, "échec", "échecs")}`}
                      </span>
                    ) : (
                      <span class="mono">
                        {formatDateTime(reminder.sentAt)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      <Dialog id="new-invoice" title="Enregistrer une facture">
        <ActionForm
          action={`${base}/invoices`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
          creditsFromAmount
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
            <input name="issuedOn" type="date" required value={props.today} />
          </label>
          <label>
            Montant HT (€)
            <input
              name="amount"
              required
              inputmode="decimal"
              placeholder="100,00"
            />
          </label>
          <label>
            Prix d'un crédit HT (€)
            <input
              name="creditPrice"
              inputmode="decimal"
              value={
                props.creditPrice === null ? "" : formatRate(props.creditPrice)
              }
            />
          </label>
          <label>
            Crédits accordés
            <input
              name="credits"
              inputmode="decimal"
              placeholder="montant ÷ prix d'un crédit"
            />
          </label>
          <p class="hint">
            {props.invoiceReminders ? (
              <>Relances au client à 30, 45 et 60 jours sans paiement.</>
            ) : (
              <>Relances désactivées.</>
            )}{" "}
            <a href="/settings">Réglages</a>
          </p>
          <button type="submit">Enregistrer la facture</button>
        </ActionForm>
      </Dialog>

      <Dialog id="adjust" title="Ajuster le solde">
        <ActionForm
          action={`${base}/adjustments`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
        >
          <input
            type="hidden"
            name="idempotencyKey"
            value={props.adjustmentKey}
          />
          <label>
            Crédits (+ pour en offrir, − pour en retirer)
            <input
              name="credits"
              required
              inputmode="decimal"
              placeholder="10"
            />
          </label>
          <label>
            Note (obligatoire)
            <input
              name="note"
              required
              maxlength={500}
              placeholder="Crédits offerts"
            />
          </label>
          <p class="hint">Sous un seuil, le client reçoit un mail.</p>
          <button type="submit">Ajuster le solde</button>
        </ActionForm>
      </Dialog>

      <Dialog id={CREDIT_NOTE_DIALOG} title="Enregistrer un avoir">
        <p class="hint">
          Émettez d'abord l'avoir dans votre plateforme de facturation.{" "}
          <Help id="credit-note">
            Ses crédits sortent du solde ; une facture annulée n'est plus due ni
            relancée. Une copie se rembourse depuis l'historique des crédits.
          </Help>
        </p>
        <ActionForm
          action={`${base}/credit-notes`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
        >
          <label>
            Facture annulée
            <select name="invoiceId">
              <option value="">aucune : crédits remboursés</option>
              {open.map((i) => (
                <option value={String(i.id)}>
                  {i.number}
                  {i.dueCents > 0 &&
                    ` (reste ${formatCents(i.dueCents)}, ${formatCreditsOf(i.creditsHundredths - i.cancelledCreditsHundredths)})`}
                </option>
              ))}
            </select>
          </label>
          <label>
            N° d'avoir
            <input name="number" required maxlength={64} />
          </label>
          <label>
            Date
            <input name="issuedOn" type="date" required value={props.today} />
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
            Note (obligatoire)
            <input name="note" required maxlength={500} />
          </label>
          <button type="submit">Enregistrer l'avoir</button>
        </ActionForm>
      </Dialog>
    </ClientPage>
  );
}

/** A key's limits, within its client's « Apps » tab. */
export function ClientKeyLimitsView(props: {
  session: PageSession;
  client: ClientRecord;
  listing: AppKeyListing;
  fields: KeyLimitsFields;
  errors: readonly string[];
}) {
  const { client, listing } = props;
  return (
    <ClientPage
      session={props.session}
      client={client}
      tab="apps"
      title={`Limites de la clé n° ${listing.id}`}
      notice={keyLimitsNotice(props.errors)}
    >
      <p class="toolbar">
        <a href={clientTabPath(client.id, "apps")}>← Apps du client</a>
      </p>
      <KeyLimitsPanel
        csrfToken={props.session.csrfToken}
        listing={listing}
        fields={props.fields}
        action={`/clients/${client.id}/app-keys/${listing.id}/limits`}
      />
    </ClientPage>
  );
}

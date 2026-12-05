/** @jsxImportSource hono/jsx */

import type {
  AppKeyListing,
  AppSigningKeyListing,
  NewAppKey,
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
  WaitingReports,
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
  RECENT_HINT,
  WaitingNotice,
} from "./billing-views";
import { TrendChart } from "./charts";
import {
  dayIn,
  formatCents,
  formatCountOf,
  formatCredits,
  formatCreditsOf,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatRate,
  formatUsd,
  monthLabel,
  shortMonthLabel,
} from "./format";
import {
  ActionForm,
  Dialog,
  DialogButton,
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
export type ClientTab = "overview" | "apps" | "settings" | "billing";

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
      return "Sous le seuil de blocage : ses appels sont refusés. Recréditez-le par une facture ou un ajustement.";
    case "no_consumption":
      return "Aucune consommation sur les 30 derniers jours : pas de projection.";
    case "threshold_on":
      return `Au rythme des 30 derniers jours (${formatCreditsOf(Math.round(projection.consumedHundredths / 30))} par jour), seuil de blocage atteint vers le ${formatDay(projection.day)}.`;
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

/** The actions on an invoice still due: mark it paid, or cancel it. */
function InvoiceActions(props: {
  invoice: Invoice;
  /** The invoice's path: `/paid` and `/cancel` follow it. */
  action: string;
  csrfToken: string;
  today: string;
}) {
  const { invoice } = props;
  if (invoice.dueCents <= 0) return null;
  const leftCredits =
    invoice.creditsHundredths - invoice.cancelledCreditsHundredths;
  const paid = `paid-${invoice.id}`;
  const cancel = `cancel-${invoice.id}`;
  return (
    <>
      <DialogButton dialog={paid} class="secondary small">
        Marquer payée
      </DialogButton>{" "}
      <DialogButton dialog={cancel} class="secondary small">
        Annuler la facture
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
      <Dialog id={cancel} title={`Annuler la facture ${invoice.number}`}>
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
          class="stack"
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
          <label>
            Note (obligatoire)
            <input name="note" required maxlength={500} />
          </label>
          <button type="submit" class="danger">
            Annuler la facture
          </button>
        </ActionForm>
      </Dialog>
    </>
  );
}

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
          <strong>La passerelle refuse la version {status.version}</strong> : le
          seuil de blocage est sous son plancher.{" "}
          <a href={clientTabPath(props.clientId, "settings")}>
            Corrigez le seuil
          </a>
          .
        </div>
      );
    case "needs_restart":
      return (
        <div class="notice notice-error" role="status" id="state-refusal">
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
            text: "Aucun taux USD → EUR : aucune copie ne peut être débitée.",
            fix: { href: "/settings", label: "Fixer le taux" },
          },
    tariff: () =>
      item.status === "ok"
        ? { text: "Tarif fixé.", fix: null }
        : {
            text: "Aucun tarif : ses copies ne peuvent pas être débitées.",
            fix: { href: tab("settings"), label: "Fixer le tarif" },
          },
    app: () =>
      item.status === "ok"
        ? {
            text: "Une app rattachée a sa clé d'app et sa clé de signature.",
            fix: null,
          }
        : item.status === "unknown"
          ? {
              text: "Passerelle illisible : les clés des apps sont inconnues.",
              fix: null,
            }
          : {
              text: "Aucune app rattachée n'a à la fois une clé d'app et une clé de signature actives.",
              fix: { href: tab("apps"), label: "Régler les apps" },
            },
    gateway_state: () =>
      stateStatus.kind === "confirmed"
        ? {
            text: `À jour sur la passerelle (version ${stateStatus.version}).`,
            fix: null,
          }
        : stateStatus.kind === "pending"
          ? {
              text: "En attente de la passerelle : la dernière modification s'applique dès qu'elle confirme sa version (synchronisation toutes les 30 secondes).",
              fix: null,
            }
          : stateStatus.kind === "unpriced"
            ? {
                text: "Aucun état envoyé à la passerelle : il lui faut le tarif du client et le taux (ci-dessus).",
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
            text: "Solde sous le seuil de blocage : la passerelle refuse ses appels.",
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
    <ClientPage
      title="Registre"
      client={client}
      tab={null}
      session={session}
      notice={props.notice}
    >
      <Panel
        title="Mouvements"
        help={
          <>
            Le solde est la somme de tous les mouvements. Aucun mouvement ne se
            modifie ni ne s'efface : une erreur se corrige par un nouveau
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
                          title={`Rembourser la copie (mouvement n° ${m.id})`}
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
  return (
    <ClientPage
      title={`Relevé de ${monthLabel(props.month)}`}
      client={client}
      tab={null}
      session={session}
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
  waiting: readonly WaitingReports[];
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
            <dt title={monthLabel(props.month)}>
              Consommé ({shortMonthLabel(props.month)})
            </dt>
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
            meta={<span>jusqu'à 90 jours, projection sur 30</span>}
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
            title="Dernières copies débitées"
            meta={
              <>
                <a href={`${base}/statement`}>Relevé mensuel</a>
                <a href={`${base}/ledger`}>Registre</a>
              </>
            }
          >
            {props.latestCopies.length === 0 ? (
              <p class="empty">
                Aucune copie débitée en {monthLabel(props.month)}.
              </p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Signalée le</th>
                    <th>Copie et app</th>
                    <th class="num">Crédits</th>
                  </tr>
                </thead>
                <tbody>
                  {props.latestCopies.map((line) => (
                    <tr class={line.refunded ? "muted" : undefined}>
                      <td class="mono">{formatDateTime(line.at)}</td>
                      <td class="wrap">
                        <code>{line.copyRef}</code>{" "}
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
            confirm={`Détacher ${app} ? Ses prochaines copies attendront un client.`}
          >
            <input type="hidden" name="app" value={app} />
            <button type="submit" class="link small">
              Détacher
            </button>
          </ActionForm>
        </>
      }
    >
      <div class="key-group">
        <h3>
          Clés d'app{" "}
          <span class="dim">(l'app les présente à chaque appel)</span>
        </h3>
        {activeAppKeys.length === 0 ? (
          <p class="empty">
            Aucune clé d'app active : l'app ne peut pas appeler.
          </p>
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
        <h3>
          Clés de signature{" "}
          <span class="dim">(l'app signe ses rapports de consommation)</span>
        </h3>
        {activeSigningKeys.length === 0 ? (
          <p class="empty">
            Aucune clé de signature active : ses copies ne sont pas signalées.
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
            L'app garde sa clé privée Ed25519 ; collez ici sa moitié publique.
            Deux clés actives pendant une rotation.
          </p>
          <ActionForm
            action={`${base}/${app}/signing-keys`}
            csrfToken={props.csrfToken}
            needsRecentCheck
            class="stack"
          >
            <label>
              Clé publique (base64url, SPKI DER)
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

/** The client's apps and their keys, in one place. */
export function ClientAppsView(props: {
  session: PageSession;
  client: ClientRecord;
  /** Each app of the client with its keys; null when the gateway could not be read. */
  apps: readonly ClientAppKeys[] | null;
  /** Apps with a key and no client, offered when adding one. */
  freeApps: readonly string[];
  /** A key just created, shown once. */
  newKey?: NewAppKey | null;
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
      {props.newKey != null && (
        <NewKeyOnce
          created={props.newKey}
          limits={`/clients/${client.id}/app-keys/${props.newKey.id}/limits`}
          signingKeys={`#app-${props.newKey.app}`}
        />
      )}
      <div class="toolbar">
        <DialogButton dialog="new-app">Ajouter une app</DialogButton>
        <span class="hint">{RECENT_HINT}</span>
      </div>
      {props.apps === null && (
        <p class="notice notice-error">
          La passerelle n'a pas pu être lue : les clés des apps manquent.
          Rechargez la page.
        </p>
      )}
      {client.apps.length === 0 ? (
        <p class="empty">
          Aucune app : « Ajouter une app » la rattache à ce client ; ses copies
          lui sont débitées.
        </p>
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
              name="app"
              required
              pattern="[a-z0-9][a-z0-9\-]{0,62}"
              placeholder="sample-app-prod"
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
          <p class="hint">
            Une app par environnement (<code>-prod</code>, <code>-preprod</code>
            ) : minuscules, chiffres et tirets. Une app qui a déjà une clé et
            pas de client est proposée.
          </p>
          <button type="submit">Ajouter l'app</button>
        </ActionForm>
      </Dialog>
    </ClientPage>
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
              Un nouveau tarif s'applique aux copies signalées à partir de son
              enregistrement ; les débits déjà faits gardent le leur, et chaque
              version reste dans l'historique.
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
              ? "Fixez le tarif et le taux pour voir ce que coûte une copie."
              : `Une copie qui coûte ${formatEuros(props.example.costMicroUsd).slice(0, -2)} USD (${formatEuros(props.example.costMicroEur)}) → ${formatCreditsOf(props.example.debitHundredths)} → ${formatEuros(props.example.valueMicroEur)} pour le client.`}
          </p>
        </Panel>
        <Panel
          title="Seuils"
          help={
            <>
              Sous le seuil d'alerte, le client et vous recevez un mail. Sous le
              seuil de blocage, la passerelle refuse ses appels ; il peut être
              négatif (un découvert), jusqu'au plancher configuré.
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
          <span class="hint">{RECENT_HINT}</span>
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
                  <td class="num">{formatEuros(price.creditPriceMicroEur)}</td>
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

/** Invoices, adjustments, credit notes and reminders, each with its dialog. */
export function ClientBillingView(props: {
  session: PageSession;
  client: ClientRecord;
  invoices: readonly Invoice[];
  creditNotes: readonly CreditNote[];
  /** The latest adjustments, newest first. */
  adjustments: readonly Movement[];
  reminders: readonly ReminderListing[];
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
      <Panel
        title="Factures"
        id="invoices"
        meta={
          <DialogButton dialog="new-invoice" class="small">
            Enregistrer une facture
          </DialogButton>
        }
        help={
          <>
            Les factures sont émises dans la plateforme de facturation
            électronique, jamais ici : l'admin n'en garde que la référence. Une
            facture enregistrée accorde ses crédits ; sans paiement, des
            relances partent à 30, 45 et 60 jours. Une facture ne s'efface pas :
            elle s'annule par un avoir.
          </>
        }
      >
        {props.invoices.length === 0 ? (
          <p class="empty">
            Aucune facture : en enregistrer une accorde ses crédits au client.
          </p>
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
      <Dialog id="new-invoice" title="Enregistrer une facture">
        <ActionForm
          action={`${base}/invoices`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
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
      </Dialog>

      <Panel
        title="Ajustements"
        meta={
          <DialogButton dialog="adjust" class="small">
            Ajuster le solde
          </DialogButton>
        }
      >
        {props.adjustments.length === 0 ? (
          <p class="empty">
            Aucun ajustement : un ajustement ajoute ou retire des crédits sans
            facture, par exemple des crédits offerts.
          </p>
        ) : (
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
        )}
      </Panel>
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
          <p class="hint">
            Un solde qui passe sous le seuil d'alerte ou sous le seuil de
            blocage envoie un mail au client, en copie à vous ; un solde négatif
            est demandé en confirmation.
          </p>
          <button type="submit">Ajuster le solde</button>
        </ActionForm>
      </Dialog>

      <Panel
        title="Avoirs"
        meta={
          <DialogButton dialog="new-credit-note" class="small">
            Enregistrer un avoir
          </DialogButton>
        }
      >
        {props.creditNotes.length === 0 ? (
          <p class="empty">
            Aucun avoir : un avoir rembourse des crédits en argent ou annule une
            facture, et ses crédits sortent du solde.
          </p>
        ) : (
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
        )}
      </Panel>
      <Dialog id="new-credit-note" title="Enregistrer un avoir">
        <p class="hint">
          Un avoir émis dans la plateforme de facturation : des crédits
          remboursés en argent (fin de contrat), ou une facture annulée en tout
          ou en partie. Pour rendre le débit d'une copie, utilisez « Rembourser
          » dans le registre.
        </p>
        <ActionForm
          action={`${base}/credit-notes`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="stack"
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
          <label>
            Note (obligatoire)
            <input name="note" required maxlength={500} />
          </label>
          <button type="submit">Enregistrer l'avoir</button>
        </ActionForm>
      </Dialog>

      <Panel title="Relances et alertes">
        {props.reminders.length === 0 ? (
          <p class="empty">
            Aucune : les relances de factures impayées et les alertes de solde
            partent d'elles-mêmes, par mail.
          </p>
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

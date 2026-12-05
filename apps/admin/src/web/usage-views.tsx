/** @jsxImportSource hono/jsx */
import type {
  AppKeyListing,
  CopyUsageList,
  MonthUsage,
  PriceList,
  Provider,
  UsageDay,
  UsageMonth,
} from "@iamlucasb/metered-protocol";
import type { ExchangeRateFeedStatus } from "../billing/exchange-rate-feed";
import type { CopyDebit, Invoice, WaitingReports } from "../billing/ledger";
import type { MonthMargin } from "../billing/margin";
import type { DriftCheck } from "../prices/price-book";
import { ColumnChart } from "./charts";
import {
  daysOfMonth,
  formatCount,
  formatCountOf,
  formatCreditsOf,
  formatDateTime,
  formatDay,
  formatEuros,
  formatRate,
  formatShare,
  formatUsd,
  formatUsdExact,
  formatUsdShort,
  monthLabel,
  shortMonthLabel,
} from "./format";
import { ActionForm, Page, type PageSession, Panel } from "./layout";
import { capReached, spentUsd } from "./operation-views";
import { PROVIDER_LABELS, totalOf, totalsBy } from "./usage-totals";

function Usd(props: { microUsd: number }) {
  return (
    <span title={`${formatUsdExact(props.microUsd)} USD`}>
      {formatUsd(props.microUsd)}
    </span>
  );
}

/** A count that needs a look when it is not zero. */
function Flagged(props: { value: number }) {
  return (
    <span class={props.value > 0 ? "flag" : undefined}>
      {formatCount(props.value)}
    </span>
  );
}

/**
 * The months as tabs, oldest left: the last six, and the shown one if it is
 * older. The year shows on the first tab and on each January.
 */
export function MonthTabs(props: {
  action: string;
  month: string;
  months: readonly string[];
}) {
  const recent = [...props.months].sort().reverse().slice(0, 6);
  const months = (
    recent.includes(props.month) ? recent : [props.month, ...recent]
  )
    .sort()
    .slice(-7);
  return (
    <nav class="tabs" aria-label="Mois">
      {months.map((month, i) => (
        <a
          href={`${props.action}?month=${month}`}
          aria-current={month === props.month ? "page" : undefined}
          title={monthLabel(month)}
        >
          {shortMonthLabel(month)}
          {(i === 0 || month.endsWith("-01")) && ` ${month.slice(0, 4)}`}
        </a>
      ))}
    </nav>
  );
}

/** A figure of a row of key figures. */
export function Kpi(props: {
  label: string;
  value: string;
  sub?: string;
  /** Needs a look: coloured. */
  tone?: "warn" | "error" | "ok" | undefined;
}) {
  return (
    <div class="kpi">
      <p class="kpi-label">{props.label}</p>
      <p
        class={
          props.tone === undefined
            ? "kpi-value num"
            : `kpi-value num ${props.tone}`
        }
      >
        {props.value}
      </p>
      {props.sub !== undefined && <p class="kpi-sub">{props.sub}</p>}
    </div>
  );
}

/** Axis ticks: whole amounts without their zeros. */
const tickEuros = (microEur: number) =>
  formatEuros(microEur).replace(/,00(?=\u00a0€)/, "");
const tickUsd = (microUsd: number) => formatUsd(microUsd).replace(/,?0+$/, "");

/** Something the operator should look at, on the overview. */
type Attention = {
  readonly level: "urgent" | "warn" | "info";
  readonly title: string;
  readonly detail: string;
  readonly href: string;
  /** It can be marked seen: it shows again once it counts more calls. */
  readonly acknowledge?: { readonly topic: string; readonly calls: number };
};

const LEVEL_BADGES: Record<Attention["level"], [string, string]> = {
  urgent: ["badge-error", "urgent"],
  warn: ["badge-warn", "à voir"],
  info: ["badge-info", "info"],
};

const WAITING_SHORT: Record<WaitingReports["reason"], string> = {
  no_client: "app sans client",
  no_pricing: "aucun tarif ou taux en vigueur",
  unknown_cost: "coût incomplet, à accepter",
};

/** An unpaid invoice older than this many days is urgent. */
const LATE_INVOICE_DAYS = 30;

function attentionItems(input: {
  session: PageSession;
  month: string;
  margin: MonthMargin;
  usageTotal: ReturnType<typeof totalOf>;
  usageRows: MonthUsage["rows"];
  priceList: PriceList;
  /** The apps a client has. */
  attachedApps: ReadonlySet<string>;
  acknowledgedCalls: (topic: string) => number;
  toConfirm: number;
  unpaid: readonly (Invoice & { readonly clientId: number })[];
  waiting: readonly WaitingReports[];
  /** Reports of the gateway in conflict with the ledger's. */
  reportConflicts: number;
  /** The app keys, with their limits and spend. */
  keys: readonly AppKeyListing[];
  /** The last check of the price list against models.dev, or null. */
  priceCheck: DriftCheck | null;
  priceListVersion: string;
  openDrafts: number;
  today: string;
  /** The daily ECB rate's state, and the rate in force now. */
  exchangeRate: ExchangeRateAttentionInput;
}): Attention[] {
  const items: Attention[] = [];
  const clientName = (id: number | null) =>
    input.session.clients.find((client) => client.id === id)?.name ?? null;
  if (input.margin.realCostMicroEur === null) {
    items.push({
      level: "urgent",
      title: "Aucun taux USD → EUR",
      detail: "aucune copie ne peut être débitée ni la marge calculée",
      href: "/settings",
    });
  }
  items.push(...exchangeRateAttention(input.exchangeRate));
  for (const client of input.session.clients) {
    if (client.standing === "blocked" || client.standing === "low") {
      items.push({
        level: client.standing === "blocked" ? "urgent" : "warn",
        title: `${client.name} : ${client.standing === "blocked" ? "solde sous le seuil de blocage, appels refusés" : "solde sous le seuil d'alerte"}`,
        detail: formatCreditsOf(client.balanceHundredths),
        href: `/clients/${client.id}`,
      });
    }
  }
  const lateBefore = new Date(
    Date.parse(`${input.today}T00:00:00.000Z`) - LATE_INVOICE_DAYS * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  for (const invoice of input.unpaid) {
    const late = invoice.issuedOn < lateBefore;
    items.push({
      level: late ? "urgent" : "info",
      title: `Facture ${invoice.number} ${late ? "impayée" : "à encaisser"}`,
      detail: `${clientName(invoice.clientId) ?? "client inconnu"}, émise le ${formatDay(invoice.issuedOn)}`,
      href: `/clients/${invoice.clientId}`,
    });
  }
  for (const waiting of input.waiting) {
    items.push({
      level: "warn",
      title: `${formatCountOf(waiting.reports, "copie", "copies")} en attente de débit`,
      detail: `${waiting.app} : ${WAITING_SHORT[waiting.reason]}`,
      href:
        waiting.clientId === null ? "/clients" : `/clients/${waiting.clientId}`,
    });
  }
  if (input.reportConflicts > 0) {
    items.push({
      level: "urgent",
      title: `${formatCountOf(input.reportConflicts, "rapport", "rapports")} de la passerelle en conflit`,
      detail:
        "un id ou une copie déjà tenus, avec un autre contenu : rien n'est débité ; comparez les deux stockages (une restauration ?)",
      href: "/clients",
    });
  }
  for (const key of input.keys) {
    const reached = capReached(key);
    if (reached === null || key.limits === null || key.spend === null) {
      continue;
    }
    const day = reached === "24h";
    items.push({
      level: "urgent",
      title: `${key.app} : plafond de ${day ? "24 h" : "30 jours"} atteint`,
      detail: `clé n° ${key.id}, ses appels sont refusés (429) : ${spentUsd(day ? key.spend.lastDayMicroUsd : key.spend.last30DaysMicroUsd)} USD sur ${formatUsdShort(day ? key.limits.safetyCapPerDayMicroUsd : key.limits.safetyCapPer30DaysMicroUsd)} USD`,
      href: `/keys/${key.id}/limits`,
    });
  }
  const waitingWithoutClient = new Set(
    input.waiting.filter((w) => w.clientId === null).map((w) => w.app),
  );
  for (const { key: app, totals } of totalsBy(input.usageRows, (r) => r.app)) {
    if (input.attachedApps.has(app) || waitingWithoutClient.has(app)) continue;
    items.push({
      level: "warn",
      title: `${app} : app sans client`,
      detail: `${formatCountOf(totals.calls, "appel", "appels")} ce mois-ci ; ses copies ne seront débitées qu'une fois l'app rattachée à un client`,
      href: "/clients",
    });
  }
  const priced = (provider: Provider, model: string | null) =>
    input.priceList.models.some(
      (entry) =>
        entry.provider === provider &&
        (entry.model === model || (entry.aliases ?? []).includes(model ?? "")),
    );
  for (const { key, totals } of totalsBy(
    input.usageRows.filter((row) => row.callsWithoutPrice > 0),
    (row) => `${row.provider}/${row.model ?? "unknown-model"}`,
  )) {
    const [provider, model] = key.split("/") as [Provider, string];
    if (priced(provider, model)) continue;
    const topic = `no-price:${key}:${input.month}`;
    const calls = totals.callsWithoutPrice;
    if (calls <= input.acknowledgedCalls(topic)) continue;
    items.push({
      level: "warn",
      title: `${key} : ${formatCountOf(calls, "appel", "appels")} sans prix`,
      detail: "modèle absent de la grille de prix : fixez son prix",
      href: `/prices/own?provider=${provider}&model=${encodeURIComponent(model)}`,
      acknowledge: { topic, calls },
    });
  }
  const unknownTopic = `unknown-usage:${input.month}`;
  const unknownCalls = input.usageTotal.callsWithUnknownUsage;
  if (unknownCalls > input.acknowledgedCalls(unknownTopic)) {
    items.push({
      level: "warn",
      title: `${formatCountOf(unknownCalls, "appel", "appels")} à usage inconnu`,
      detail:
        "réponse sans usage lisible, ou coupée : le fournisseur a pu les facturer",
      href: `/usage?month=${input.month}`,
      acknowledge: { topic: unknownTopic, calls: unknownCalls },
    });
  }
  if (input.toConfirm > 0) {
    items.push({
      level: "info",
      title: `${formatCount(input.toConfirm)} prix à confirmer`,
      detail: "dans la grille de prix en service",
      href: "/prices",
    });
  }
  items.push(...priceAttention(input));
  const order = { urgent: 0, warn: 1, info: 2 };
  return items.sort((a, b) => order[a.level] - order[b.level]);
}

/** What « À traiter » reads of the daily ECB rate. */
export type ExchangeRateAttentionInput = {
  readonly feed: ExchangeRateFeedStatus;
  readonly inForceMicroEurPerUsd: number | null;
};

/**
 * In the automatic mode: a rate the ECB gave that was refused, and a rate
 * not updated for the configured days (ADR 0036).
 */
function exchangeRateAttention(input: ExchangeRateAttentionInput): Attention[] {
  const { feed, inForceMicroEurPerUsd } = input;
  if (feed.mode !== "auto") return [];
  const items: Attention[] = [];
  const check = feed.lastCheck;
  if (feed.stale !== null) {
    items.push({
      level: "warn",
      title: `Taux USD → EUR non mis à jour depuis ${formatCountOf(feed.stale.days, "jour", "jours")}`,
      detail: `${
        check?.outcome === "implausible"
          ? "le taux de la BCE a été refusé"
          : `la BCE n'a pas pu être lue (${check?.reason ?? "aucune lecture"})`
      } ; le dernier taux reste en vigueur`,
      href: "/settings",
    });
  }
  if (
    check?.outcome === "implausible" &&
    check.microEurPerUsd !== null &&
    check.rateDate !== null
  ) {
    items.push({
      level: "warn",
      title: "Taux BCE refusé",
      detail: `1 USD = ${formatRate(check.microEurPerUsd)} € le ${formatDay(check.rateDate)} : plus de ${feed.maxChangePercent} % d'écart avec ${inForceMicroEurPerUsd === null ? "le taux en vigueur" : `${formatRate(inForceMicroEurPerUsd)} €`} ; vérifiez-le et fixez le taux à la main s'il est juste`,
      href: "/settings",
    });
  }
  return items;
}

/** What the last check against models.dev and the open drafts call for. */
function priceAttention(input: {
  priceCheck: DriftCheck | null;
  priceListVersion: string;
  openDrafts: number;
}): Attention[] {
  const items: Attention[] = [];
  const check = input.priceCheck;
  if (check?.outcome === "failed") {
    items.push({
      level: "warn",
      title: "Contrôle de la grille impossible",
      detail: `models.dev n'a pas pu être lu (${check.reason ?? "inconnu"})`,
      href: "/prices#check",
    });
  }
  // Findings about another version than the active one are stale.
  if (
    check?.outcome === "ok" &&
    check.activeVersion === input.priceListVersion
  ) {
    const differs = check.findings.filter((f) => f.kind === "differs");
    if (differs.length > 0) {
      items.push({
        level: "warn",
        title: `${formatCount(differs.length)} prix diffèrent de models.dev`,
        detail: `${formatCountOf(new Set(differs.map((f) => f.model)).size, "modèle", "modèles")} de la grille en service`,
        href: "/prices#check",
      });
    }
    const announced = new Map<string, { model: string; effectiveOn: string }>();
    for (const { kind, model, effectiveOn } of check.findings) {
      if (kind === "upcoming" && effectiveOn !== null) {
        announced.set(`${model} ${effectiveOn}`, { model, effectiveOn });
      }
    }
    for (const { model, effectiveOn } of announced.values()) {
      items.push({
        level: "info",
        title: `Prix annoncé au ${formatDay(effectiveOn)}`,
        detail: `${model}, d'après models.dev`,
        href: "/prices#check",
      });
    }
  }
  if (input.openDrafts > 0) {
    items.push({
      level: "info",
      title: `${formatCountOf(input.openDrafts, "brouillon", "brouillons")} de grille à approuver`,
      detail: "rien ne change avant votre approbation",
      href: "/prices#drafts",
    });
  }
  return items;
}

/** A month of the overview's chart: the operator's margin that month. */
export type MarginMonth = {
  readonly month: string;
  readonly margin: MonthMargin;
};

export function OverviewView(props: {
  session: PageSession;
  month: string;
  months: readonly string[];
  usage: MonthUsage;
  priceList: PriceList;
  /** Six months up to the shown one, oldest first; the last is the shown one. */
  trend: readonly MarginMonth[];
  unpaid: readonly (Invoice & { readonly clientId: number })[];
  waiting: readonly WaitingReports[];
  reportConflicts: number;
  keys: readonly AppKeyListing[];
  /** The apps a client has. */
  attachedApps: ReadonlySet<string>;
  /** The calls of a topic of « À traiter » when it was marked seen. */
  acknowledgedCalls: (topic: string) => number;
  priceCheck: DriftCheck | null;
  openDrafts: number;
  today: string;
  exchangeRate: ExchangeRateAttentionInput;
}) {
  const total = totalOf(props.usage.rows);
  const providers = totalsBy(props.usage.rows, (row) => row.provider);
  const toConfirm = props.priceList.models.filter((m) => m.toConfirm).length;
  const margin = props.trend.at(-1)?.margin ?? {
    realCostMicroUsd: total.costMicroUsd,
    realCostMicroEur: null,
    debitedHundredths: 0,
    valueMicroEur: 0,
    marginMicroEur: null,
  };
  const attention = attentionItems({
    session: props.session,
    month: props.month,
    margin,
    usageTotal: total,
    usageRows: props.usage.rows,
    priceList: props.priceList,
    attachedApps: props.attachedApps,
    acknowledgedCalls: props.acknowledgedCalls,
    toConfirm,
    unpaid: props.unpaid,
    waiting: props.waiting,
    reportConflicts: props.reportConflicts,
    keys: props.keys,
    priceCheck: props.priceCheck,
    priceListVersion: props.priceList.version,
    openDrafts: props.openDrafts,
    today: props.today,
    exchangeRate: props.exchangeRate,
  });
  const urgent = attention.filter((a) => a.level === "urgent").length;
  return (
    <Page
      title="Vue d'ensemble"
      screen="overview"
      session={props.session}
      actions={
        <MonthTabs action="/" month={props.month} months={props.months} />
      }
    >
      <section
        class="kpis"
        aria-label={`Chiffres de ${monthLabel(props.month)}`}
      >
        <Kpi
          label="Facturé"
          value={formatEuros(margin.valueMicroEur)}
          sub={`${formatCreditsOf(margin.debitedHundredths)} ${Math.abs(margin.debitedHundredths) < 200 ? "débité" : "débités"}`}
        />
        <Kpi
          label="Coût fournisseurs"
          value={
            margin.realCostMicroEur === null
              ? "—"
              : formatEuros(margin.realCostMicroEur)
          }
          sub={`${formatUsd(total.costMicroUsd)} USD`}
        />
        <Kpi
          label="Marge"
          value={
            margin.marginMicroEur === null
              ? "—"
              : formatEuros(margin.marginMicroEur)
          }
          sub={
            margin.marginMicroEur === null
              ? "sans taux en vigueur"
              : `${formatShare(margin.marginMicroEur, margin.valueMicroEur)} du facturé`
          }
          tone={
            margin.marginMicroEur !== null && margin.marginMicroEur < 0
              ? "error"
              : undefined
          }
        />
        <Kpi label="Appels" value={formatCount(total.calls)} />
        <Kpi
          label="En échec"
          value={formatCount(total.failedCalls)}
          sub={formatShare(total.failedCalls, total.calls)}
          tone={total.failedCalls > 0 ? "warn" : undefined}
        />
        <Kpi
          label="Sans prix"
          value={formatCount(total.callsWithoutPrice)}
          sub="modèle hors grille"
          tone={total.callsWithoutPrice > 0 ? "warn" : undefined}
        />
        <Kpi
          label="Usage inconnu"
          value={formatCount(total.callsWithUnknownUsage)}
          sub="réponse illisible"
          tone={total.callsWithUnknownUsage > 0 ? "warn" : undefined}
        />
      </section>

      <div class="cols uneven">
        <Panel title="Facturé, coût et marge" meta={<span>6 mois, en €</span>}>
          <ColumnChart
            id="margin-trend"
            title="Facturé, coût fournisseurs et marge, par mois"
            summary={`Les crédits débités aux clients, en euros, le coût de tous les appels au taux de fin de mois, et leur écart, de ${monthLabel(props.trend[0]?.month ?? props.month)} à ${monthLabel(props.month)}.`}
            categories={props.trend.map((m) => monthLabel(m.month))}
            axisLabels={props.trend.map((m) => shortMonthLabel(m.month))}
            head="Mois"
            series={[
              {
                name: "Facturé",
                tone: "series-1",
                values: props.trend.map((m) => m.margin.valueMicroEur),
              },
              {
                name: "Coût fournisseurs",
                tone: "series-2",
                values: props.trend.map((m) => m.margin.realCostMicroEur ?? 0),
              },
              {
                name: "Marge",
                tone: "series-ok",
                values: props.trend.map((m) => m.margin.marginMicroEur ?? 0),
              },
            ]}
            format={formatEuros}
            formatTick={tickEuros}
            width={680}
          />
          <p class="panel-foot hint">
            Coût : tous les appels du mois, apps sans client et tentatives en
            échec comprises, au taux USD → EUR de fin de mois.
          </p>
        </Panel>
        <Panel
          title="À traiter"
          meta={
            <span>
              {attention.length === 0
                ? "rien"
                : `${formatCountOf(urgent, "urgent", "urgents")}, ${formatCountOf(attention.length - urgent, "autre", "autres")}`}
            </span>
          }
        >
          {attention.length === 0 ? (
            <p class="empty">Rien à traiter.</p>
          ) : (
            <ul class="alerts">
              {attention.map((item) => {
                const [badge, label] = LEVEL_BADGES[item.level];
                return (
                  <li>
                    <span class={`badge ${badge}`}>{label}</span>
                    <span class="alert-text">
                      <a href={item.href}>{item.title}</a>
                      <span class="dim">{item.detail}</span>
                    </span>
                    {item.acknowledge !== undefined && (
                      <ActionForm
                        action="/attention/acknowledge"
                        csrfToken={props.session.csrfToken}
                        class="alert-seen"
                      >
                        <input
                          type="hidden"
                          name="topic"
                          value={item.acknowledge.topic}
                        />
                        <input
                          type="hidden"
                          name="calls"
                          value={String(item.acknowledge.calls)}
                        />
                        <button
                          type="submit"
                          class="link small"
                          title="Ne plus l'afficher, jusqu'à de nouveaux appels"
                        >
                          Vu
                        </button>
                      </ActionForm>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>

      <Panel
        title="Fournisseurs"
        meta={
          <span>
            USD, {monthLabel(props.month)},{" "}
            <a href={`/usage?month=${props.month}`}>détail</a>
          </span>
        }
      >
        {providers.length === 0 ? (
          <p class="empty">Aucun appel ce mois-ci.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Fournisseur</th>
                <th class="num">Appels</th>
                <th class="num">En échec</th>
                <th class="num">Sans prix</th>
                <th class="num">Usage inconnu</th>
                <th class="num">Coût (USD)</th>
              </tr>
            </thead>
            <tbody>
              {providers.map(({ key, totals }) => (
                <tr>
                  <td>{PROVIDER_LABELS[key]}</td>
                  <td class="num">{formatCount(totals.calls)}</td>
                  <td class="num">
                    <Flagged value={totals.failedCalls} />
                  </td>
                  <td class="num">
                    <Flagged value={totals.callsWithoutPrice} />
                  </td>
                  <td class="num">
                    <Flagged value={totals.callsWithUnknownUsage} />
                  </td>
                  <td class="num">
                    <Usd microUsd={totals.costMicroUsd} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th>Total</th>
                <td class="num">{formatCount(total.calls)}</td>
                <td class="num">{formatCount(total.failedCalls)}</td>
                <td class="num">{formatCount(total.callsWithoutPrice)}</td>
                <td class="num">{formatCount(total.callsWithUnknownUsage)}</td>
                <td class="num">
                  <Usd microUsd={total.costMicroUsd} />
                </td>
              </tr>
            </tfoot>
          </table>
        )}
        <p class="panel-foot hint">
          Grille de prix en service : <code>{props.priceList.version}</code>
          {toConfirm > 0 && `, dont ${toConfirm} prix à confirmer`}.{" "}
          {props.usage.priceListVersions.length > 0 &&
            `Versions utilisées ce mois-ci : ${props.usage.priceListVersions.join(", ")}.`}{" "}
          Un appel sans prix est compté sans coût : son modèle manque à la
          grille. Un appel à usage inconnu aussi : le fournisseur a pu le
          facturer, mais sa réponse ne disait pas son usage ou a été coupée
          avant la fin.
        </p>
      </Panel>
    </Page>
  );
}

/** A copy's debit, linked to its line of the client's ledger. */
function CopyDebitCell(props: { debit: CopyDebit | null }) {
  const { debit } = props;
  if (debit === null) {
    return <span class="dim">non débitée</span>;
  }
  return (
    <a href={`/clients/${debit.clientId}/ledger#movement-${debit.movementId}`}>
      débitée : {formatCreditsOf(debit.debitedHundredths)}
      {debit.refunded && ", remboursée"}
    </a>
  );
}

/** The client an app belongs to, for the usage tables. */
export type AppClient = { readonly id: number; readonly name: string };

export function UsageView(props: {
  session: PageSession;
  month: string;
  months: readonly UsageMonth[];
  usage: MonthUsage;
  days: readonly UsageDay[];
  copies: CopyUsageList;
  ref: string | null;
  refError: boolean;
  appClients: ReadonlyMap<string, AppClient>;
  /** The debit of each listed copy that has one, by `app` and copy ref. */
  copyDebit: (app: string, copyRef: string) => CopyDebit | null;
}) {
  const total = totalOf(props.usage.rows);
  const apps = totalsBy(props.usage.rows, (row) => row.app);
  const models = totalsBy(
    props.usage.rows,
    (row) => `${row.provider}\u0000${row.model ?? ""}`,
  );
  const days = daysOfMonth(props.month);
  const byDay = new Map(props.days.map((day) => [day.day, day]));
  const dayValues = (pick: (day: UsageDay) => number) =>
    days.map((day) => {
      const known = byDay.get(day);
      return known === undefined ? 0 : pick(known);
    });
  const dayAxis = days.map((day) => {
    const n = Number(day.slice(8));
    return n === 1 || n % 5 === 0 ? String(n) : "";
  });
  const dayNames = days.map(formatDay);
  return (
    <Page
      title="Consommation"
      screen="usage"
      session={props.session}
      actions={
        <>
          <MonthTabs
            action="/usage"
            month={props.month}
            months={props.months.map((m) => m.month)}
          />
          <a
            class="button secondary"
            href={`/usage/export?month=${props.month}`}
          >
            Exporter (TSV)
          </a>
        </>
      }
    >
      <p class="no-content">
        Aucun contenu n'est conservé : seules les métadonnées des appels le
        sont.
      </p>

      <div class="cols">
        <Panel
          title="Coût par jour"
          meta={<span>USD, {monthLabel(props.month)}</span>}
        >
          <ColumnChart
            id="cost-per-day"
            title={`Coût des appels par jour, ${monthLabel(props.month)}`}
            summary={`Le coût en dollars des appels de chaque jour de ${monthLabel(props.month)}, toutes apps confondues ; ${formatUsd(total.costMicroUsd)} USD au total.`}
            categories={dayNames}
            axisLabels={dayAxis}
            head="Jour"
            series={[
              {
                name: "Coût (USD)",
                tone: "series-1",
                values: dayValues((day) => day.costMicroUsd),
              },
            ]}
            format={formatUsd}
            formatTick={tickUsd}
            width={560}
            height={150}
          />
        </Panel>
        <Panel
          title="Appels à surveiller"
          meta={<span>par jour, {monthLabel(props.month)}</span>}
        >
          <ColumnChart
            id="calls-to-watch"
            title={`Appels en échec, sans prix et à usage inconnu par jour, ${monthLabel(props.month)}`}
            summary={`${formatCountOf(total.failedCalls, "appel", "appels")} en échec, ${formatCount(total.callsWithoutPrice)} sans prix et ${formatCount(total.callsWithUnknownUsage)} à usage inconnu ce mois-ci, jour par jour. Un appel peut être en échec et à usage inconnu à la fois.`}
            categories={dayNames}
            axisLabels={dayAxis}
            head="Jour"
            series={[
              {
                name: "En échec",
                tone: "series-error",
                values: dayValues((day) => day.failedCalls),
              },
              {
                name: "Sans prix",
                tone: "series-warn",
                values: dayValues((day) => day.callsWithoutPrice),
              },
              {
                name: "Usage inconnu",
                tone: "series-info",
                values: dayValues((day) => day.callsWithUnknownUsage),
              },
            ]}
            format={formatCount}
            formatTick={formatCount}
            width={560}
            height={150}
          />
        </Panel>
      </div>

      <Panel title="Par app" meta={<span>coût en USD</span>}>
        {apps.length === 0 ? (
          <p class="empty">Aucun appel ce mois-ci.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>App</th>
                <th>Client</th>
                <th class="num">Appels</th>
                <th class="num">En échec</th>
                <th class="num">Sans prix</th>
                <th class="num">Usage inconnu</th>
                <th class="num">Coût (USD)</th>
              </tr>
            </thead>
            <tbody>
              {apps.map(({ key, totals }) => {
                const client = props.appClients.get(key);
                return (
                  <tr>
                    <td>
                      <code>{key}</code>
                    </td>
                    <td>
                      {client === undefined ? (
                        <span class="badge badge-warn">sans client</span>
                      ) : (
                        <a href={`/clients/${client.id}`}>{client.name}</a>
                      )}
                    </td>
                    <td class="num">{formatCount(totals.calls)}</td>
                    <td class="num">
                      <Flagged value={totals.failedCalls} />
                    </td>
                    <td class="num">
                      <Flagged value={totals.callsWithoutPrice} />
                    </td>
                    <td class="num">
                      <Flagged value={totals.callsWithUnknownUsage} />
                    </td>
                    <td class="num">
                      <Usd microUsd={totals.costMicroUsd} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th colspan={2}>Total</th>
                <td class="num">{formatCount(total.calls)}</td>
                <td class="num">{formatCount(total.failedCalls)}</td>
                <td class="num">{formatCount(total.callsWithoutPrice)}</td>
                <td class="num">{formatCount(total.callsWithUnknownUsage)}</td>
                <td class="num">
                  <Usd microUsd={total.costMicroUsd} />
                </td>
              </tr>
            </tfoot>
          </table>
        )}
      </Panel>

      <div class="cols uneven">
        <Panel
          title="Par fournisseur et modèle"
          meta={<span>tokens, pages, USD</span>}
        >
          {models.length === 0 ? (
            <p class="empty">Aucun appel ce mois-ci.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Modèle</th>
                  <th class="num">Appels</th>
                  <th class="num">Entrée</th>
                  <th class="num">Sortie</th>
                  <th class="num">Pages</th>
                  <th class="num">Coût (USD)</th>
                </tr>
              </thead>
              <tbody>
                {models.map(({ key, totals }) => {
                  const [provider, model] = key.split("\u0000");
                  return (
                    <tr>
                      <td class="wrap">
                        <span class="dim">
                          {PROVIDER_LABELS[provider as Provider]}
                        </span>{" "}
                        <code>{model === "" ? "(inconnu)" : model}</code>
                        {totals.callsWithoutPrice > 0 && (
                          <span class="badge badge-error">
                            {formatCount(totals.callsWithoutPrice)} sans prix
                          </span>
                        )}
                      </td>
                      <td class="num">{formatCount(totals.calls)}</td>
                      <td class="num">{formatCount(totals.inputTokens)}</td>
                      <td class="num">{formatCount(totals.outputTokens)}</td>
                      <td class="num">{formatCount(totals.units)}</td>
                      <td class="num">
                        <Usd microUsd={totals.costMicroUsd} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Par mois">
          {props.months.length === 0 ? (
            <p class="empty">Aucun appel enregistré.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Mois</th>
                  <th class="num">Appels</th>
                  <th class="num">En échec</th>
                  <th class="num">Coût (USD)</th>
                </tr>
              </thead>
              <tbody>
                {props.months.map((month) => (
                  <tr
                    aria-current={
                      month.month === props.month ? "true" : undefined
                    }
                  >
                    <td>
                      <a href={`/usage?month=${month.month}`}>
                        {monthLabel(month.month)}
                      </a>
                    </td>
                    <td class="num">{formatCount(month.calls)}</td>
                    <td class="num">
                      <Flagged value={month.failedCalls} />
                    </td>
                    <td class="num">
                      <Usd microUsd={month.costMicroUsd} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>

      <Panel
        title="Copies"
        id="copies"
        meta={
          <form method="get" action="/usage#copies" class="ref-search">
            <input type="hidden" name="month" value={props.month} />
            <label>
              Référence
              <input
                name="ref"
                value={props.ref ?? ""}
                placeholder="tout ou partie"
                spellcheck={false}
                autocomplete="off"
                maxlength={64}
              />
            </label>
            <button type="submit" class="secondary">
              Chercher
            </button>
            {props.ref !== null && (
              <a href={`/usage?month=${props.month}#copies`}>Effacer</a>
            )}
          </form>
        }
      >
        {props.refError ? (
          <p class="notice notice-error">
            Une référence ne contient que A-Z, a-z, 0-9, _ et -.
          </p>
        ) : (
          <p class="panel-note hint">
            {props.ref === null
              ? `Copies de ${monthLabel(props.month)}, la plus récente d'abord.`
              : "Recherche dans tous les mois."}{" "}
            Le coût additionne toutes les tentatives ; la référence{" "}
            <code>internal</code> regroupe les appels sans copie.
          </p>
        )}
        {props.copies.copies.length === 0 ? (
          <p class="empty">Aucune copie.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Référence</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Appels</th>
                <th class="num">En échec</th>
                <th class="num">Coût (USD)</th>
                <th>Dernier appel</th>
                <th>Débit</th>
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.map((copy) => (
                <tr>
                  <td>
                    <code>{copy.copyRef}</code>
                  </td>
                  <td>
                    <code class="dim">{copy.app}</code>
                  </td>
                  <td class="num">
                    <span class={copy.attempts > 1 ? "flag" : undefined}>
                      {formatCount(copy.attempts)}
                    </span>
                  </td>
                  <td class="num">{formatCount(copy.calls)}</td>
                  <td class="num">
                    <Flagged value={copy.failedCalls} />
                  </td>
                  <td class="num">
                    <Usd microUsd={copy.costMicroUsd} />
                  </td>
                  <td class="mono">{formatDateTime(copy.lastCallAt)}</td>
                  <td>
                    <CopyDebitCell
                      debit={props.copyDebit(copy.app, copy.copyRef)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {props.copies.truncated && (
          <p class="panel-foot hint">
            Liste limitée aux 200 copies les plus récentes : affinez la
            recherche.
          </p>
        )}
      </Panel>
    </Page>
  );
}

/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import { formatCount, formatPrice, formatUsd } from "../format";
import { PROVIDER_LABELS, totalOf, totalsBy } from "../usage-totals";
import {
  alertsOf,
  type ClientSummary,
  operatorHistory,
  operatorMonth,
  PROTOTYPE_MONTHS,
} from "./prototype-data";
import {
  ACTOR_LABELS,
  AUDIT_LABELS,
  credits,
  dayLabel,
  euros,
  type Frame,
  href,
  linePoints,
  monthLabel,
  monthNeighbours,
  monthShort,
  ProtoDocument,
  percent,
  type Variant,
} from "./prototype-frame";

// PROTOTYPE, throwaway. Variant C « Finance »: an editorial, light,
// figures-first reading. Serif headings, a masthead with the month, large
// numbers, charts of revenue, cost and margin, ledgers set like an account
// book, generous whitespace. The admin as a monthly report.

const SECTIONS = [
  { key: "overview", path: "/", label: "Le mois" },
  { key: "clients", path: "/clients", label: "Clients" },
  { key: "usage", path: "/usage", label: "Consommation" },
  { key: "keys", path: "/keys", label: "Clés d'app" },
  { key: "prices", path: "/prices", label: "Grille de prix" },
  { key: "audit", path: "/audit", label: "Journal" },
  { key: "security", path: "/security", label: "Sécurité" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

function Masthead(props: {
  frame: Frame;
  section: SectionKey;
  month?: { path: string; month: string; extra?: Record<string, string> };
}) {
  const { frame } = props;
  const month = props.month;
  const around =
    month === undefined
      ? null
      : monthNeighbours(month.month, [...PROTOTYPE_MONTHS]);
  return (
    <header class="masthead">
      <div class="masthead-top">
        <a class="wordmark" href={href(frame, "/")}>
          metered
        </a>
        <p class="edition">
          {month !== undefined && around !== null ? (
            <>
              {around.previous !== null ? (
                <a
                  href={href(frame, month.path, {
                    ...month.extra,
                    month: around.previous,
                  })}
                >
                  ← {monthLabel(around.previous)}
                </a>
              ) : (
                <span />
              )}
              <strong>{monthLabel(month.month)}</strong>
              {around.next !== null ? (
                <a
                  href={href(frame, month.path, {
                    ...month.extra,
                    month: around.next,
                  })}
                >
                  {monthLabel(around.next)} →
                </a>
              ) : (
                <span class="muted">mois en cours</span>
              )}
            </>
          ) : (
            <span class="muted">Administration de la passerelle</span>
          )}
        </p>
        <a class="masthead-out" href={href(frame, "/sign-in")}>
          Se déconnecter
        </a>
      </div>
      <nav class="sections">
        {SECTIONS.map((section) => (
          <a
            href={href(frame, section.path)}
            aria-current={section.key === props.section ? "page" : undefined}
          >
            {section.label}
          </a>
        ))}
      </nav>
    </header>
  );
}

function Page(props: {
  frame: Frame;
  section: SectionKey;
  title: string;
  month?: { path: string; month: string; extra?: Record<string, string> };
  children?: Child;
}) {
  return (
    <ProtoDocument
      frame={props.frame}
      title={props.title}
      stylesheet="variant-c.css"
    >
      <Masthead
        frame={props.frame}
        section={props.section}
        {...(props.month !== undefined && { month: props.month })}
      />
      <main>
        {props.frame.stubNotice !== null && (
          <aside class="stub">
            <span class="kicker">Prototype</span>
            {props.frame.stubNotice.replace(/^Prototype : /, "")}
          </aside>
        )}
        {props.children}
      </main>
      <footer class="colophon">
        metered, administration. Montants en euros au taux fictif du prototype ;
        coûts fournisseurs en dollars à la source.
      </footer>
    </ProtoDocument>
  );
}

/** Revenue and cost bars per month, margin as a line, in one SVG. */
function MonthsChart(props: {
  months: readonly { month: string; revenue: number; cost: number }[];
  current: string;
  width?: number;
  height?: number;
}) {
  const width = props.width ?? 560;
  const height = props.height ?? 240;
  const top = 16;
  const bottom = 28;
  const plot = height - top - bottom;
  const max = Math.max(...props.months.map((m) => m.revenue), 1);
  const slot = width / props.months.length;
  const barWidth = Math.min(22, slot / 3.2);
  const y = (value: number) => top + plot - (value / max) * plot;
  const margins = props.months.map((m) => m.revenue - m.cost);
  const marginPoints = margins
    .map(
      (value, i) =>
        `${(i * slot + slot / 2).toFixed(1)},${y(value).toFixed(1)}`,
    )
    .join(" ");
  return (
    <svg
      class="chart"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Crédits consommés, coût et marge par mois"
    >
      {[0.25, 0.5, 0.75, 1].map((f) => (
        <line class="grid" x1="0" x2={width} y1={y(max * f)} y2={y(max * f)} />
      ))}
      <line class="axis" x1="0" x2={width} y1={top + plot} y2={top + plot} />
      {props.months.map((m, i) => {
        const x = i * slot + slot / 2;
        return (
          <g class={m.month === props.current ? "current" : undefined}>
            <rect
              class="revenue"
              x={(x - barWidth - 1).toFixed(1)}
              y={y(m.revenue).toFixed(1)}
              width={barWidth.toFixed(1)}
              height={(top + plot - y(m.revenue)).toFixed(1)}
            />
            <rect
              class="cost"
              x={(x + 1).toFixed(1)}
              y={y(m.cost).toFixed(1)}
              width={barWidth.toFixed(1)}
              height={(top + plot - y(m.cost)).toFixed(1)}
            />
            <text class="label" x={x} y={height - 8} text-anchor="middle">
              {monthShort(m.month)}
            </text>
          </g>
        );
      })}
      <polyline class="margin" points={marginPoints} />
      {margins.map((value, i) => (
        <circle
          class="margin-dot"
          cx={(i * slot + slot / 2).toFixed(1)}
          cy={y(value).toFixed(1)}
          r="3.5"
        />
      ))}
    </svg>
  );
}

function Legend() {
  return (
    <p class="legend">
      <span class="key key-revenue" /> crédits consommés
      <span class="key key-cost" /> coût fournisseurs
      <span class="key key-margin" /> marge
    </p>
  );
}

/** A horizontal bar: cost, then margin, on the client's revenue. */
function SplitBar(props: { cost: number; revenue: number; max: number }) {
  const width = 280;
  const scale = (v: number) => (props.max === 0 ? 0 : (v / props.max) * width);
  return (
    <svg class="split" width={width} height="14" aria-hidden="true">
      <rect
        class="split-cost"
        x="0"
        y="2"
        width={scale(props.cost).toFixed(1)}
        height="10"
      />
      <rect
        class="split-margin"
        x={scale(props.cost).toFixed(1)}
        y="2"
        width={scale(props.revenue - props.cost).toFixed(1)}
        height="10"
      />
    </svg>
  );
}

function Area(props: {
  values: readonly number[];
  width?: number;
  height?: number;
}) {
  const width = props.width ?? 180;
  const height = props.height ?? 44;
  const points = linePoints(props.values, width, height - 4);
  return (
    <svg
      class="area"
      width={width}
      height={height}
      viewBox={`0 -2 ${width} ${height}`}
      aria-hidden="true"
    >
      <polygon points={`0,${height - 4} ${points} ${width},${height - 4}`} />
      <polyline points={points} />
    </svg>
  );
}

const HEALTH_TEXT = {
  ok: "à jour",
  watch: "à surveiller",
  alert: "à traiter",
} as const;

function Figure(props: {
  label: string;
  value: string;
  note?: string;
  tone?: string | undefined;
}) {
  return (
    <div class={`figure${props.tone ? ` ${props.tone}` : ""}`}>
      <p class="kicker">{props.label}</p>
      <p class="figure-value">{props.value}</p>
      {props.note !== undefined && <p class="figure-note">{props.note}</p>}
    </div>
  );
}

function clientRows(clients: readonly ClientSummary[]) {
  return clients.map((summary) => ({
    summary,
    revenue: summary.month.revenueCents,
    cost: summary.month.costCents,
  }));
}

export const variantC: Variant = {
  key: "C",
  name: "Finance",

  overview(props) {
    const frame = props;
    const operator = operatorMonth(props.month);
    const history = operatorHistory();
    const total = totalOf(props.usage.rows);
    const alerts = alertsOf(props.clients);
    const rows = clientRows(props.clients);
    const max = Math.max(...rows.map((r) => r.revenue), 1);
    const previous =
      history[history.findIndex((m) => m.month === props.month) - 1];
    return (
      <Page
        frame={frame}
        section="overview"
        title="Le mois"
        month={{ path: "/", month: props.month }}
      >
        <section class="hero">
          <div class="hero-text">
            <p class="kicker">Marge de {monthLabel(props.month)}</p>
            <p class="hero-figure">{euros(operator.marginCents)}</p>
            <p class="hero-sentence">
              Les clients ont consommé{" "}
              <strong>{euros(operator.revenueCents)}</strong> de crédits ; les
              fournisseurs ont coûté{" "}
              <strong>{euros(operator.costCents)}</strong>. Marge de{" "}
              {percent(operator.marginCents, operator.revenueCents)}
              {previous !== undefined && (
                <>
                  , contre{" "}
                  {percent(previous.marginCents, previous.revenueCents)} en{" "}
                  {monthLabel(previous.month)}
                </>
              )}
              . Le mois court jusqu'au 30 : les chiffres sont arrêtés au 18.
            </p>
          </div>
          <figure class="hero-chart">
            <MonthsChart
              months={history.map((m) => ({
                month: m.month,
                revenue: m.revenueCents,
                cost: m.costCents,
              }))}
              current={props.month}
            />
            <Legend />
          </figure>
        </section>

        <section class="figures">
          <Figure
            label="Copies facturées"
            value={formatCount(operator.copies)}
            note="dernière tentative de chaque copie"
          />
          <Figure
            label="Revenu par copie"
            value={euros(
              Math.round(operator.revenueCents / Math.max(operator.copies, 1)),
            )}
            note={`coût ${euros(Math.round(operator.costCents / Math.max(operator.copies, 1)))}`}
          />
          <Figure
            label="Appels relayés"
            value={formatCount(total.calls)}
            note={`${formatCount(total.failedCalls)} en échec`}
          />
          <Figure
            label="À encaisser"
            value={euros(props.clients.reduce((s, c) => s + c.unpaidCents, 0))}
            note="deux factures ouvertes"
            tone="warn"
          />
        </section>

        <section class="two">
          <div>
            <h2>Par client</h2>
            <table class="ledger">
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Coût puis marge</th>
                  <th class="num">Consommé</th>
                  <th class="num">Marge</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ summary, revenue, cost }) => (
                  <tr>
                    <td>
                      <a
                        class="client-name"
                        href={href(frame, `/clients/${summary.client.slug}`, {
                          month: props.month,
                        })}
                      >
                        {summary.client.name}
                      </a>
                      <span class={`status status-${summary.health}`}>
                        {HEALTH_TEXT[summary.health]}
                      </span>
                    </td>
                    <td>
                      <SplitBar cost={cost} revenue={revenue} max={max} />
                    </td>
                    <td class="num">{euros(revenue)}</td>
                    <td class="num">
                      {euros(revenue - cost)}
                      <span class="pct">
                        {percent(revenue - cost, revenue)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <h2>À lire</h2>
            <ol class="notes">
              {alerts.map((alert) => (
                <li class={`note-${alert.level}`}>
                  <a href={href(frame, alert.path)}>{alert.title}.</a>{" "}
                  {alert.detail}
                </li>
              ))}
            </ol>
          </div>
        </section>
      </Page>
    );
  },

  clients(props) {
    const frame = props;
    const revenue = props.clients.reduce((s, c) => s + c.month.revenueCents, 0);
    const margin = props.clients.reduce((s, c) => s + c.month.marginCents, 0);
    const sorted = [...props.clients].sort(
      (a, b) => b.month.revenueCents - a.month.revenueCents,
    );
    return (
      <Page
        frame={frame}
        section="clients"
        title="Clients"
        month={{ path: "/clients", month: props.month }}
      >
        <header class="page-head">
          <h1>Clients</h1>
          <p class="standfirst">
            Trois clients ont consommé {euros(revenue)} de crédits en{" "}
            {monthLabel(props.month)}, pour une marge de {euros(margin)}.
            Classés par crédits consommés.
          </p>
          <a
            class="action"
            href={href(frame, "/clients", { stub: "new-client" })}
          >
            Nouveau client
          </a>
        </header>
        <ol class="ranking">
          {sorted.map((summary, i) => (
            <li>
              <span class="rank">{i + 1}</span>
              <div class="rank-name">
                <a
                  href={href(frame, `/clients/${summary.client.slug}`, {
                    month: props.month,
                  })}
                >
                  {summary.client.name}
                </a>
                <p class="meta">
                  ×{summary.client.multiple} le coût ·{" "}
                  {euros(summary.client.creditPriceCents)} le crédit ·{" "}
                  {summary.client.apps.length === 1
                    ? "1 app"
                    : `${summary.client.apps.length} apps`}
                </p>
                <span class={`status status-${summary.health}`}>
                  {HEALTH_TEXT[summary.health]}
                </span>
              </div>
              <div class="rank-chart">
                <Area values={summary.history.map((m) => m.revenueCents)} />
                <p class="meta">six mois de crédits consommés</p>
              </div>
              <Figure
                label="Consommé"
                value={euros(summary.month.revenueCents, 0)}
                note={`${credits(summary.month.creditsHundredths, 0)} crédits`}
              />
              <Figure
                label="Marge"
                value={euros(summary.month.marginCents, 0)}
                note={percent(
                  summary.month.marginCents,
                  summary.month.revenueCents,
                )}
              />
              <Figure
                label="Solde"
                value={credits(summary.balanceHundredths, 0)}
                note={
                  summary.unpaidCents > 0
                    ? `${euros(summary.unpaidCents)} à encaisser`
                    : "crédits"
                }
                tone={summary.balanceHundredths < 0 ? "bad" : undefined}
              />
            </li>
          ))}
        </ol>
      </Page>
    );
  },

  client(props) {
    const frame = props;
    const { summary } = props;
    const { client } = summary;
    const base = `/clients/${client.slug}`;
    const shown = props.statement.slice(0, 10);
    return (
      <Page
        frame={frame}
        section="clients"
        title={client.name}
        month={{ path: base, month: props.month }}
      >
        <header class="page-head">
          <p class="kicker">
            <a href={href(frame, "/clients")}>Clients</a> · client depuis le{" "}
            {dayLabel(client.since)}
          </p>
          <h1>{client.name}</h1>
          <p class="standfirst">
            Facturé {client.multiple} fois le coût de ses copies, au crédit de{" "}
            {euros(client.creditPriceCents)} : chaque crédit couvre{" "}
            {euros(Math.round(client.creditPriceCents / client.multiple))} de
            coût. Solde de{" "}
            <strong class={summary.balanceHundredths < 0 ? "bad" : undefined}>
              {credits(summary.balanceHundredths)} crédits
            </strong>
            {summary.unpaidCents > 0 && (
              <>, {euros(summary.unpaidCents)} à encaisser</>
            )}
            .
          </p>
          <p class="actions">
            <a class="action" href={href(frame, base, { stub: "credit" })}>
              Vendre des crédits
            </a>
            <a
              class="action quiet"
              href={href(frame, base, { stub: "adjust" })}
            >
              Ajuster le solde
            </a>
          </p>
        </header>

        <section class="two wide-right">
          <div>
            <h2>Conditions</h2>
            <dl class="terms">
              <dt>Tarif</dt>
              <dd>×{client.multiple}</dd>
              <dt>Prix du crédit</dt>
              <dd>{euros(client.creditPriceCents)}</dd>
              <dt>Coût par crédit</dt>
              <dd>
                {euros(Math.round(client.creditPriceCents / client.multiple))}
              </dd>
              <dt>Factures à</dt>
              <dd class="small">{client.contact}</dd>
            </dl>
            <h2>Apps</h2>
            <ul class="apps">
              {client.apps.map((app) => {
                const key = props.keys.find(
                  (k) => k.app === app.app && k.revokedAt === null,
                );
                return (
                  <li>
                    <code>{app.app}</code>
                    <span class="meta">
                      {app.billed ? "facturée" : "non facturée"} ·{" "}
                      {key ? `clé n° ${key.id}` : "sans clé"}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
          <figure>
            <h2>Six mois</h2>
            <MonthsChart
              months={summary.history.map((m) => ({
                month: m.month,
                revenue: m.revenueCents,
                cost: m.costCents,
              }))}
              current={props.month}
              width={640}
              height={220}
            />
            <Legend />
          </figure>
        </section>

        <h2>Factures</h2>
        <table class="ledger">
          <thead>
            <tr>
              <th>Numéro</th>
              <th>Émise le</th>
              <th>Échéance</th>
              <th class="num">Crédits</th>
              <th class="num">Montant</th>
              <th>État</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {summary.invoices.map((invoice) => (
              <tr>
                <td>
                  <a href={href(frame, base, { stub: "invoice" })}>
                    {invoice.number}
                  </a>
                </td>
                <td>{dayLabel(invoice.issuedOn)}</td>
                <td>{dayLabel(invoice.dueOn)}</td>
                <td class="num">{credits(invoice.creditsHundredths, 0)}</td>
                <td class="num">{euros(invoice.amountCents)}</td>
                <td>
                  <span
                    class={`status status-${invoice.status === "paid" ? "ok" : invoice.status === "overdue" ? "alert" : "watch"}`}
                  >
                    {invoice.status === "paid"
                      ? `payée le ${dayLabel(invoice.paidOn ?? "")}`
                      : invoice.status === "overdue"
                        ? "en retard"
                        : "à payer"}
                  </span>
                  {invoice.reminders.length > 0 && (
                    <span class="meta">
                      {" "}
                      {invoice.reminders.length === 1
                        ? "une relance"
                        : `${invoice.reminders.length} relances`}
                      , la dernière le{" "}
                      {dayLabel(invoice.reminders.at(-1) ?? "")}
                    </span>
                  )}
                </td>
                <td class="row-actions">
                  {invoice.status !== "paid" && (
                    <>
                      <a href={href(frame, base, { stub: "remind" })}>
                        Relancer
                      </a>
                      <a href={href(frame, base, { stub: "paid" })}>
                        Marquer payée
                      </a>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>Registre des crédits</h2>
        <table class="ledger book">
          <thead>
            <tr>
              <th>Date</th>
              <th>Libellé</th>
              <th class="num">Entrées</th>
              <th class="num">Sorties</th>
              <th class="num">Solde</th>
            </tr>
          </thead>
          <tbody>
            {props.ledger.map((move) => (
              <tr>
                <td class="nowrap">{dayLabel(move.on)}</td>
                <td>{move.label}</td>
                <td class="num in">
                  {move.creditsHundredths > 0
                    ? credits(move.creditsHundredths)
                    : ""}
                </td>
                <td class="num out">
                  {move.creditsHundredths < 0
                    ? credits(-move.creditsHundredths)
                    : ""}
                </td>
                <td class={`num${move.balanceHundredths < 0 ? " bad" : ""}`}>
                  {credits(move.balanceHundredths)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <section class="appendix">
          <h2>Annexe : relevé de {monthLabel(props.month)}, copie par copie</h2>
          <p class="meta">
            {formatCount(props.statement.length)} copies,{" "}
            {credits(summary.month.creditsHundredths)} crédits,{" "}
            {euros(summary.month.revenueCents)}. Seule la dernière tentative est
            facturée.{" "}
            <a
              href={href(frame, base, {
                month: props.month,
                stub: "statement",
              })}
            >
              Exporter le relevé complet
            </a>
          </p>
          <table class="ledger small">
            <thead>
              <tr>
                <th>Référence de copie</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Crédits</th>
                <th class="num">Montant</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((line) => (
                <tr>
                  <td>
                    <code>{line.copy.copyRef}</code>
                  </td>
                  <td>
                    <code>{line.copy.app}</code>
                  </td>
                  <td class="num">{line.copy.attempts}</td>
                  <td class="num">{credits(line.creditsHundredths)}</td>
                  <td class="num">{euros(line.amountCents)}</td>
                  <td class="nowrap">{dayLabel(line.copy.lastCallAt)}</td>
                </tr>
              ))}
              <tr class="more">
                <td colspan={6}>
                  … et {formatCount(props.statement.length - shown.length)}{" "}
                  autres copies
                </td>
              </tr>
            </tbody>
          </table>
        </section>
      </Page>
    );
  },

  usage(props) {
    const frame = props;
    const total = totalOf(props.usage.rows);
    const providers = totalsBy(props.usage.rows, (row) => row.provider).sort(
      (a, b) => b.totals.costMicroUsd - a.totals.costMicroUsd,
    );
    const apps = totalsBy(props.usage.rows, (row) => row.app).sort(
      (a, b) => b.totals.costMicroUsd - a.totals.costMicroUsd,
    );
    const models = totalsBy(props.usage.rows, (row) => row.model ?? "");
    const maxApp = Math.max(...apps.map((a) => a.totals.costMicroUsd), 1);
    const months = [...props.months].reverse();
    return (
      <Page
        frame={frame}
        section="usage"
        title="Consommation"
        month={{ path: "/usage", month: props.month }}
      >
        <header class="page-head">
          <h1>Où va le coût</h1>
          <p class="standfirst">
            {formatCount(total.calls)} appels en {monthLabel(props.month)}, pour{" "}
            {formatUsd(total.costMicroUsd)} dollars de coût fournisseurs.{" "}
            {formatCount(total.callsWithoutPrice)} appels n'ont pas de prix :
            leur modèle manque à la grille.
          </p>
          <a
            class="action quiet"
            href={href(frame, "/usage", { month: props.month, stub: "export" })}
          >
            Exporter le mois (TSV)
          </a>
        </header>
        <section class="two">
          <div>
            <h2>Par fournisseur</h2>
            <ul class="shares">
              {providers.map(({ key, totals }) => (
                <li>
                  <span class="share-label">{PROVIDER_LABELS[key]}</span>
                  <span class="share-value">
                    {percent(totals.costMicroUsd, total.costMicroUsd)}
                  </span>
                  <svg
                    class="share"
                    width="100%"
                    height="8"
                    viewBox="0 0 100 8"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect
                      class="share-track"
                      x="0"
                      y="0"
                      width="100"
                      height="8"
                    />
                    <rect
                      x="0"
                      y="0"
                      width={(
                        (totals.costMicroUsd / total.costMicroUsd) *
                        100
                      ).toFixed(1)}
                      height="8"
                    />
                  </svg>
                  <span class="meta">
                    {formatUsd(totals.costMicroUsd)} USD ·{" "}
                    {formatCount(totals.calls)} appels ·{" "}
                    {formatCount(totals.failedCalls)} en échec
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2>Six mois de coût</h2>
            <Area
              values={months.map((m) => m.costMicroUsd)}
              width={480}
              height={150}
            />
            <p class="axis-labels">
              {months.map((m) => (
                <span>{monthShort(m.month)}</span>
              ))}
            </p>
          </div>
        </section>
        <h2>Par app</h2>
        <table class="ledger">
          <thead>
            <tr>
              <th>App</th>
              <th>Client</th>
              <th />
              <th class="num">Appels</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {apps.map(({ key, totals }) => {
              const client = props.clients.find((c) =>
                c.apps.some((a) => a.app === key),
              );
              return (
                <tr>
                  <td>
                    <code>{key}</code>
                  </td>
                  <td>
                    {client ? (
                      <a href={href(frame, `/clients/${client.slug}`)}>
                        {client.name}
                      </a>
                    ) : (
                      <span class="status status-watch">sans client</span>
                    )}
                  </td>
                  <td>
                    <SplitBar
                      cost={totals.costMicroUsd}
                      revenue={totals.costMicroUsd}
                      max={maxApp}
                    />
                  </td>
                  <td class="num">{formatCount(totals.calls)}</td>
                  <td class="num">{formatUsd(totals.costMicroUsd)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <h2>Par modèle</h2>
        <table class="ledger">
          <thead>
            <tr>
              <th>Modèle</th>
              <th class="num">Appels</th>
              <th class="num">Tokens en entrée</th>
              <th class="num">Tokens en sortie</th>
              <th class="num">Pages</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {models.map(({ key, totals }) => (
              <tr>
                <td>
                  <code>{key}</code>
                  {totals.callsWithoutPrice > 0 && (
                    <span class="status status-alert"> sans prix</span>
                  )}
                </td>
                <td class="num">{formatCount(totals.calls)}</td>
                <td class="num">{formatCount(totals.inputTokens)}</td>
                <td class="num">{formatCount(totals.outputTokens)}</td>
                <td class="num">{formatCount(totals.units)}</td>
                <td class="num">{formatUsd(totals.costMicroUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <section class="appendix">
          <h2>Annexe : dernières copies</h2>
          <form method="get" action="/usage" class="search">
            <input type="hidden" name="variant" value={frame.variant} />
            <input type="hidden" name="month" value={props.month} />
            <input
              name="ref"
              value={props.ref ?? ""}
              placeholder="Chercher une référence de copie"
            />
          </form>
          <table class="ledger small">
            <thead>
              <tr>
                <th>Référence</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Appels</th>
                <th class="num">Coût (USD)</th>
                <th>Dernier appel</th>
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.slice(0, 10).map((copy) => (
                <tr>
                  <td>
                    <code>{copy.copyRef}</code>
                  </td>
                  <td>
                    <code>{copy.app}</code>
                  </td>
                  <td class="num">{copy.attempts}</td>
                  <td class="num">{copy.calls}</td>
                  <td class="num">{formatUsd(copy.costMicroUsd)}</td>
                  <td class="nowrap">
                    {copy.lastCallAt.slice(0, 16).replace("T", " ")} UTC
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </Page>
    );
  },

  keys(props) {
    const frame = props;
    return (
      <Page frame={frame} section="keys" title="Clés d'app">
        <header class="page-head">
          <h1>Clés d'app</h1>
          <p class="standfirst">
            Une clé par app et par environnement. Pour une rotation, créez la
            nouvelle clé, passez l'app dessus, puis révoquez l'ancienne.
          </p>
          <a class="action" href={href(frame, "/keys", { created: "1" })}>
            Créer une clé
          </a>
        </header>
        {props.created !== null && (
          <section class="ticket">
            <p class="kicker">
              Clé n° {props.created.id}, pour {props.created.app}
            </p>
            <p class="ticket-key">
              <code>{props.created.key}</code>
            </p>
            <p class="ticket-warn">
              Cette clé n'est affichée qu'une fois. Copiez-la maintenant : la
              passerelle n'en garde qu'une empreinte.
            </p>
            <p class="actions">
              <span class="action">Copier</span>
              <a class="action quiet" href={href(frame, "/keys")}>
                J'ai copié la clé
              </a>
            </p>
          </section>
        )}
        {props.revoking !== null && (
          <section class="ticket danger">
            <p class="kicker">Révoquer la clé n° {props.revoking.id}</p>
            <p>
              Les appels de <code>{props.revoking.app}</code> qui présentent
              cette clé seront refusés aussitôt.
            </p>
            <p class="actions">
              <a class="action bad" href={href(frame, "/keys")}>
                Révoquer
              </a>
              <a class="action quiet" href={href(frame, "/keys")}>
                Annuler
              </a>
            </p>
          </section>
        )}
        <table class="ledger">
          <thead>
            <tr>
              <th class="num">N°</th>
              <th>App</th>
              <th>Client</th>
              <th>Créée le</th>
              <th>État</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.keys.map((key) => (
              <tr class={key.revokedAt === null ? undefined : "struck"}>
                <td class="num">{key.id}</td>
                <td>
                  <code>{key.app}</code>
                </td>
                <td>
                  {props.clients.find((c) =>
                    c.apps.some((a) => a.app === key.app),
                  )?.name ?? "aucun"}
                </td>
                <td>{dayLabel(key.createdAt)}</td>
                <td>
                  {key.revokedAt === null ? (
                    <span class="status status-ok">active</span>
                  ) : (
                    <span class="meta">
                      révoquée le {dayLabel(key.revokedAt)}
                    </span>
                  )}
                </td>
                <td class="row-actions">
                  {key.revokedAt === null && (
                    <a href={href(frame, "/keys", { revoke: String(key.id) })}>
                      Révoquer
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Page>
    );
  },

  prices(props) {
    const frame = props;
    return (
      <Page frame={frame} section="prices" title="Grille de prix">
        <header class="page-head">
          <h1>Grille de prix</h1>
          <p class="standfirst">
            Version <code>{props.priceList.version}</code>, en dollars,{" "}
            {props.priceList.models.length} modèles, tous à confirmer. La grille
            se lit ici et se modifie dans le fichier de l'opérateur, sous une
            nouvelle version.
          </p>
        </header>
        <table class="ledger">
          <thead>
            <tr>
              <th>Modèle</th>
              <th class="num">Entrée</th>
              <th class="num">Entrée en cache</th>
              <th class="num">Sortie</th>
              <th class="num">Page</th>
              <th>Relevé le</th>
            </tr>
          </thead>
          <tbody>
            {props.priceList.models.map((price) => (
              <tr>
                <td>
                  <span class="meta">{PROVIDER_LABELS[price.provider]}</span>
                  <br />
                  <code>{price.model}</code>
                </td>
                <td class="num">
                  {price.perMillionTokens
                    ? formatPrice(price.perMillionTokens.input)
                    : ""}
                </td>
                <td class="num">
                  {price.perMillionTokens?.cachedInput !== undefined
                    ? formatPrice(price.perMillionTokens.cachedInput)
                    : price.perMillionTokens
                      ? "="
                      : ""}
                </td>
                <td class="num">
                  {price.perMillionTokens
                    ? formatPrice(price.perMillionTokens.output)
                    : ""}
                </td>
                <td class="num">
                  {price.perUnit ? formatPrice(price.perUnit.price) : ""}
                </td>
                <td>
                  {dayLabel(price.checkedOn)}
                  {price.toConfirm && (
                    <span class="status status-watch"> à confirmer</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p class="meta">
          Dollars par million de tokens, ou par page. « = » : au prix de
          l'entrée.
        </p>
      </Page>
    );
  },

  audit(props) {
    const frame = props;
    const days = new Map<string, typeof props.entries>();
    for (const entry of props.entries) {
      const day = entry.at.slice(0, 10);
      days.set(day, [...(days.get(day) ?? []), entry]);
    }
    return (
      <Page frame={frame} section="audit" title="Journal">
        <header class="page-head">
          <h1>Journal</h1>
          <p class="standfirst">
            {props.chain.ok ? "Chaîne intacte" : "Chaîne rompue"} :{" "}
            {props.chain.entries} entrées, chacune liée à la précédente par son
            empreinte. Tête n° {props.head?.seq},{" "}
            <code>{props.head?.hash.slice(0, 16)}</code>.
          </p>
        </header>
        <div class="journal">
          {[...days].map(([day, entries]) => (
            <section>
              <h2 class="day">{dayLabel(day)}</h2>
              <ul>
                {entries.map((entry) => (
                  <li>
                    <span class="time">{entry.at.slice(11, 16)}</span>
                    <span>
                      <strong>
                        {AUDIT_LABELS[entry.action] ?? entry.action}
                      </strong>
                      , par {ACTOR_LABELS[entry.actor] ?? entry.actor}
                      {Object.keys(entry.details).length > 0 && (
                        <span class="meta">
                          {" "}
                          (
                          {Object.entries(entry.details)
                            .map(([k, v]) => `${k} ${v}`)
                            .join(", ")}
                          )
                        </span>
                      )}
                    </span>
                    <code class="hash">
                      n° {entry.seq} · {entry.hash.slice(0, 8)}
                    </code>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </Page>
    );
  },

  security(props) {
    const frame = props;
    return (
      <Page frame={frame} section="security" title="Sécurité">
        <header class="page-head">
          <h1>Sécurité</h1>
          <p class="standfirst">
            Deux passkeys chez deux fournisseurs, {props.recoveryCodesLeft}{" "}
            codes de secours sur dix. Votre dernière vérification date de moins
            de quinze minutes : les opérations sensibles passent sans nouvelle
            demande.
          </p>
        </header>
        <section class="two">
          <div>
            <h2>Passkeys</h2>
            <ul class="apps">
              {props.passkeys.map((passkey) => (
                <li>
                  <strong>{passkey.name}</strong>
                  <span class="meta">
                    ajoutée le {dayLabel(passkey.createdAt)}, dernier usage le{" "}
                    {dayLabel(passkey.lastUsedAt ?? "")},{" "}
                    {passkey.backedUp ? "synchronisée" : "non synchronisée"} ·{" "}
                    <a href={href(frame, "/security")}>Retirer</a>
                  </span>
                </li>
              ))}
            </ul>
            <p class="actions">
              <a
                class="action"
                href={href(frame, "/security", { stub: "add-passkey" })}
              >
                Ajouter une passkey
              </a>
            </p>
          </div>
          <div>
            <h2>Codes de secours</h2>
            <p class="big-number">
              {props.recoveryCodesLeft}
              <span>/10</span>
            </p>
            <p class="meta">
              Chacun sert une fois, si vous perdez vos passkeys. Gardez-les hors
              ligne.
            </p>
            <p class="actions">
              <a
                class="action quiet"
                href={href(frame, "/security", { stub: "codes" })}
              >
                Générer de nouveaux codes
              </a>
            </p>
          </div>
        </section>
      </Page>
    );
  },

  signIn(props) {
    const frame = props;
    return (
      <ProtoDocument
        frame={frame}
        title="Connexion"
        stylesheet="variant-c.css"
        bodyClass="signin"
      >
        <div class="signin-split">
          <section class="signin-cover">
            <p class="wordmark">metered</p>
            <p class="cover-line">
              Ce que coûtent vos copies, et ce qu'elles rapportent.
            </p>
            <p class="meta">
              Administration de la passerelle, réservée à l'opérateur.
            </p>
          </section>
          <section class="signin-form">
            <h1>Connexion</h1>
            <p class="standfirst">
              Avec votre passkey : Touch ID, un gestionnaire de mots de passe ou
              une clé de sécurité.
            </p>
            <a class="action wide" href={href(frame, "/")}>
              Se connecter avec une passkey
            </a>
            <details open={props.recoveryOpen}>
              <summary>Utiliser un code de secours</summary>
              <input placeholder="XXXX-XXXX-XXXX-XXXX" />
            </details>
            <p class="meta">Prototype : la passkey n'est pas demandée.</p>
          </section>
        </div>
      </ProtoDocument>
    );
  },
};

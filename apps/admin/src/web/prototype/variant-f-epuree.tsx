/** @jsxImportSource hono/jsx */
import type { Provider } from "@metered/protocol";
import type { Child } from "hono/jsx";
import { formatCount, formatPrice, formatUsd } from "../format";
import { PROVIDER_LABELS, totalOf, totalsBy } from "../usage-totals";
import {
  alertsOf,
  allClientSummaries,
  balanceHistory,
  type ClientSummary,
  CURRENT_MONTH,
  copyCosts,
  type OperatorMonth,
  operatorHistory,
  operatorMonth,
  PROTOTYPE_MONTHS,
  PROTOTYPE_NOW,
  type UsageDay,
  usageDays,
} from "./prototype-data";
import {
  ACTOR_LABELS,
  AUDIT_LABELS,
  credits,
  dayLabel,
  dayShort,
  euros,
  type Frame,
  href,
  INVOICE_STATUS_LABELS,
  LEDGER_KIND_LABELS,
  monthLabel,
  monthShort,
  ProtoDocument,
  percent,
  signedCredits,
  type Variant,
} from "./prototype-frame";
import { Palette } from "./variant-b-console";

// PROTOTYPE, throwaway. Variant F « Console épurée »: B, chosen, reworked
// so as not to overload the screen. One question per screen, its answer
// first, the detail behind a click; a light or dark theme (the system's by
// default, kept in localStorage); only charts that help a decision, each
// titled with its question. The sidebar keeps the clients and balances.

const NAV = [
  { key: "overview", path: "/", label: "Vue d'ensemble", go: "o" },
  { key: "usage", path: "/usage", label: "Consommation", go: "u" },
  { key: "clients", path: "/clients", label: "Clients", go: "c" },
  { key: "keys", path: "/keys", label: "Clés d'app", go: "k" },
  { key: "prices", path: "/prices", label: "Grille de prix", go: "p" },
  { key: "audit", path: "/audit", label: "Journal", go: "j" },
  { key: "security", path: "/security", label: "Sécurité", go: "s" },
] as const;

type ScreenKey = (typeof NAV)[number]["key"];

const HEALTH = {
  ok: { label: "à jour", tone: "ok" },
  watch: { label: "à surveiller", tone: "warn" },
  alert: { label: "à traiter", tone: "error" },
} as const;

const TODAY = new Date(PROTOTYPE_NOW).toISOString().slice(0, 10);
const TODAY_DAY = Number(TODAY.slice(8, 10));

function Tag(props: {
  tone: "ok" | "warn" | "error" | "muted";
  children: Child;
}) {
  return <span class={`tag tag-${props.tone}`}>{props.children}</span>;
}

function Shell(props: {
  frame: Frame;
  screen: ScreenKey;
  title: string;
  question: string;
  crumb?: { label: string; path: string };
  aside?: Child;
  children?: Child;
}) {
  const { frame } = props;
  const clients = allClientSummaries(CURRENT_MONTH);
  return (
    <ProtoDocument
      frame={frame}
      title={props.title}
      stylesheet="variant-f.css"
      headScript="theme.js"
    >
      <div class="app">
        <aside class="side">
          <a class="brand" href={href(frame, "/")}>
            <span class="brand-mark" />
            metered
          </a>
          <button type="button" class="search" data-palette-open>
            <span>Rechercher</span>
            <kbd>⌘K</kbd>
          </button>
          <nav>
            {NAV.map((item) => (
              <>
                <a
                  href={href(frame, item.path)}
                  data-go={item.go}
                  aria-current={item.key === props.screen ? "page" : undefined}
                >
                  <span>{item.label}</span>
                  <kbd>g {item.go}</kbd>
                </a>
                {item.key === "clients" && (
                  <div class="side-clients">
                    {clients.map((summary) => (
                      <a
                        href={href(frame, `/clients/${summary.client.slug}`)}
                        aria-current={
                          frame.url.pathname ===
                          `/clients/${summary.client.slug}`
                            ? "page"
                            : undefined
                        }
                      >
                        <span
                          class={`dot dot-${HEALTH[summary.health].tone}`}
                        />
                        <span class="side-name">{summary.client.name}</span>
                        <span
                          class={`num${summary.balanceHundredths < 0 ? " neg" : ""}`}
                        >
                          {credits(summary.balanceHundredths, 0)}
                        </span>
                      </a>
                    ))}
                  </div>
                )}
              </>
            ))}
          </nav>
          <div class="side-foot">
            <fieldset class="theme" aria-label="Thème">
              <button type="button" data-theme-set="system" aria-pressed="true">
                Auto
              </button>
              <button type="button" data-theme-set="light" aria-pressed="false">
                Clair
              </button>
              <button type="button" data-theme-set="dark" aria-pressed="false">
                Sombre
              </button>
            </fieldset>
            <p class="muted small">Passkey vérifiée à 09:41</p>
            <a class="muted small" href={href(frame, "/sign-in")}>
              Se déconnecter
            </a>
          </div>
        </aside>
        <div class="main">
          <header class="head">
            {props.crumb !== undefined && (
              <a class="crumb" href={href(frame, props.crumb.path)}>
                ‹ {props.crumb.label}
              </a>
            )}
            <div class="head-row">
              <div>
                <h1>{props.title}</h1>
                <p class="question">{props.question}</p>
              </div>
              {props.aside !== undefined && (
                <div class="head-aside">{props.aside}</div>
              )}
            </div>
          </header>
          {frame.stubNotice !== null && <p class="stub">{frame.stubNotice}</p>}
          <div class="content">{props.children}</div>
        </div>
      </div>
      <Palette
        frame={frame}
        open={frame.url.searchParams.get("palette") === "1"}
      />
    </ProtoDocument>
  );
}

function MonthPick(props: { frame: Frame; path: string; month: string }) {
  return (
    <nav class="months" aria-label="Mois">
      {PROTOTYPE_MONTHS.map((month) => (
        <a
          href={href(props.frame, props.path, { month })}
          aria-current={month === props.month ? "page" : undefined}
        >
          {monthShort(month)}
        </a>
      ))}
    </nav>
  );
}

/** A chart and the question it answers, the answer in one sentence. */
function ChartCard(props: {
  question: string;
  answer: Child;
  legend?: Child;
  class?: string;
  children?: Child;
}) {
  return (
    <figure class={`chart-card${props.class ? ` ${props.class}` : ""}`}>
      <figcaption>
        <h2>{props.question}</h2>
        <p>{props.answer}</p>
      </figcaption>
      {props.children}
      {props.legend !== undefined && <p class="legend">{props.legend}</p>}
    </figure>
  );
}

function Key(props: { tone: string; children: Child }) {
  return (
    <span class="key">
      <span class={`swatch swatch-${props.tone}`} />
      {props.children}
    </span>
  );
}

function Figures(props: {
  items: {
    label: string;
    value: string;
    note?: string;
    tone?: string | undefined;
  }[];
}) {
  return (
    <dl class="figures">
      {props.items.map((item) => (
        <div class={item.tone ? `fig-${item.tone}` : undefined}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
          {item.note !== undefined && <dd class="note">{item.note}</dd>}
        </div>
      ))}
    </dl>
  );
}

// Charts: plain SVG, sized by their viewBox, coloured by the theme's CSS.

function RevenueCostChart(props: { months: readonly OperatorMonth[] }) {
  const W = 700;
  const H = 250;
  const left = 56;
  const right = 8;
  const top = 26;
  const bottom = 30;
  const plot = H - top - bottom;
  const max = Math.max(...props.months.map((m) => m.revenueCents), 1);
  const y = (v: number) => top + plot - (v / max) * plot;
  const slot = (W - left - right) / props.months.length;
  const bar = Math.min(28, slot / 3.2);
  return (
    <svg
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Crédits facturés et coût fournisseurs par mois"
    >
      {[0, 0.5, 1].map((f) => (
        <>
          <line
            class="grid"
            x1={left}
            x2={W - right}
            y1={y(max * f)}
            y2={y(max * f)}
          />
          <text class="axis" x={left - 8} y={y(max * f) + 4} text-anchor="end">
            {euros(max * f, 0)}
          </text>
        </>
      ))}
      {props.months.map((m, i) => {
        const x = left + i * slot + slot / 2;
        const partial = m.month === CURRENT_MONTH;
        return (
          <g class={partial ? "partial" : undefined}>
            <rect
              class="s-revenue"
              x={x - bar - 1}
              y={y(m.revenueCents)}
              width={bar}
              height={top + plot - y(m.revenueCents)}
              rx="2"
            />
            <rect
              class="s-cost"
              x={x + 1}
              y={y(m.costCents)}
              width={bar}
              height={top + plot - y(m.costCents)}
              rx="2"
            />
            <text
              class="value"
              x={x}
              y={y(m.revenueCents) - 8}
              text-anchor="middle"
            >
              +{euros(m.marginCents, 0)}
            </text>
            <text class="axis" x={x} y={H - 10} text-anchor="middle">
              {monthShort(m.month)}
              {partial ? ` (au ${TODAY_DAY})` : ""}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function BalanceChart(props: { slug: string }) {
  const history = balanceHistory(props.slug);
  const W = 720;
  const H = 250;
  const left = 64;
  const right = 16;
  const top = 18;
  const bottom = 30;
  const plot = H - top - bottom;
  const start = Date.parse("2030-01-01T00:00:00Z");
  const now = Date.parse(`${TODAY}T00:00:00Z`);
  const day = 86_400_000;
  const zero =
    history.zeroOn === null ? null : Date.parse(`${history.zeroOn}T00:00:00Z`);
  const end = Math.min(
    Math.max(zero === null ? 0 : zero + 12 * day, now + 30 * day),
    now + 160 * day,
  );
  const x = (t: number) =>
    left + ((t - start) / (end - start)) * (W - left - right);
  const values = history.points.map((p) => p.balance);
  const max = Math.max(...values, 1);
  const min = Math.min(0, ...values);
  const y = (v: number) => top + plot - ((v - min) / (max - min)) * plot;
  const line = history.points
    .map(
      (p) =>
        `${x(Date.parse(`${p.day}T00:00:00Z`)).toFixed(1)},${y(p.balance).toFixed(1)}`,
    )
    .join(" ");
  const last = values.at(-1) ?? 0;
  const ticks: number[] = [];
  for (let m = 0; m < 12; m += 1) {
    const t = Date.UTC(2030, m, 1);
    if (t >= start && t <= end) ticks.push(t);
  }
  return (
    <svg
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Solde du client dans le temps et projection"
    >
      <line class="grid" x1={left} x2={W - right} y1={y(max)} y2={y(max)} />
      <text class="axis" x={left - 8} y={y(max) + 4} text-anchor="end">
        {credits(max, 0)}
      </text>
      <line class="zero" x1={left} x2={W - right} y1={y(0)} y2={y(0)} />
      <text class="axis" x={left - 8} y={y(0) + 4} text-anchor="end">
        0
      </text>
      {min < 0 && (
        <rect
          class="below"
          x={left}
          y={y(0)}
          width={W - left - right}
          height={y(min) - y(0)}
        />
      )}
      {ticks.map((t) => (
        <text class="axis" x={x(t)} y={H - 10} text-anchor="start">
          {monthShort(new Date(t).toISOString().slice(0, 7))}
        </text>
      ))}
      <polyline class="s-balance" points={line} />
      <line
        class="today"
        x1={x(now)}
        x2={x(now)}
        y1={top - 6}
        y2={top + plot}
      />
      <text class="axis strong" x={x(now) - 6} y={top + 4} text-anchor="end">
        aujourd'hui
      </text>
      <circle class="dot-balance" cx={x(now)} cy={y(last)} r="4" />
      {zero !== null && (
        <>
          <line
            class="s-projection"
            x1={x(now)}
            y1={y(last)}
            x2={x(zero)}
            y2={y(0)}
          />
          <circle class="dot-zero" cx={x(zero)} cy={y(0)} r="4.5" />
          <text
            class="value warn"
            x={x(zero) - 8}
            y={y(0) - 12}
            text-anchor="end"
          >
            zéro vers le {dayShort(history.zeroOn ?? "")}
          </text>
        </>
      )}
    </svg>
  );
}

function CreditsMonthChart(props: { summary: ClientSummary }) {
  const W = 340;
  const H = 250;
  const top = 24;
  const bottom = 30;
  const plot = H - top - bottom;
  const months = props.summary.history;
  const max = Math.max(...months.map((m) => m.creditsHundredths), 1);
  const slot = W / months.length;
  const bar = Math.min(30, slot * 0.6);
  const y = (v: number) => top + plot - (v / max) * plot;
  return (
    <svg
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Crédits consommés par mois"
    >
      <line class="zero" x1="0" x2={W} y1={top + plot} y2={top + plot} />
      {months.map((m, i) => {
        const x = i * slot + slot / 2;
        const partial = m.month === CURRENT_MONTH;
        return (
          <g class={partial ? "partial" : undefined}>
            <rect
              class="s-credits"
              x={x - bar / 2}
              y={y(m.creditsHundredths)}
              width={bar}
              height={top + plot - y(m.creditsHundredths)}
              rx="2"
            />
            <text
              class="value"
              x={x}
              y={y(m.creditsHundredths) - 6}
              text-anchor="middle"
            >
              {credits(m.creditsHundredths, 0)}
            </text>
            <text class="axis" x={x} y={H - 10} text-anchor="middle">
              {monthShort(m.month)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function DaysChart(props: {
  days: readonly UsageDay[];
  month: string;
  value: (day: UsageDay) => number;
  tone: string;
  label: (v: number) => string;
  height?: number;
  showValues?: boolean;
  average?: number;
  ariaLabel: string;
}) {
  const W = 520;
  const H = props.height ?? 200;
  const left = 56;
  const top = 18;
  const bottom = 26;
  const plot = H - top - bottom;
  const total = props.month === CURRENT_MONTH ? 30 : props.days.length;
  const slot = (W - left) / total;
  const values = props.days.map(props.value);
  const max = Math.max(...values, 1);
  const y = (v: number) => top + plot - (v / max) * plot;
  const weekend = (d: number) => {
    const wd = new Date(
      `${props.month}-${String(d).padStart(2, "0")}T12:00:00Z`,
    ).getUTCDay();
    return wd === 0 || wd === 6;
  };
  return (
    <svg
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={props.ariaLabel}
    >
      <line class="grid" x1={left} x2={W} y1={y(max)} y2={y(max)} />
      <text class="axis" x={left - 8} y={y(max) + 4} text-anchor="end">
        {props.label(max)}
      </text>
      <line class="zero" x1={left} x2={W} y1={top + plot} y2={top + plot} />
      {props.days.map((d, i) => {
        const v = values[i] ?? 0;
        const x = left + i * slot;
        const today = props.month === CURRENT_MONTH && d.day === TODAY_DAY;
        return (
          <g
            class={`${weekend(d.day) ? "weekend" : ""}${today ? " partial" : ""}`}
          >
            <rect
              class={`s-${props.tone}`}
              x={x + slot * 0.18}
              y={y(v)}
              width={slot * 0.64}
              height={Math.max(top + plot - y(v), v > 0 ? 1.5 : 0)}
              rx="1.5"
            />
            {props.showValues && v > 0 && (
              <text
                class="value"
                x={x + slot / 2}
                y={y(v) - 5}
                text-anchor="middle"
              >
                {props.label(v)}
              </text>
            )}
            {(d.day === 1 || d.day % 5 === 0 || today) && (
              <text
                class="axis"
                x={x + slot / 2}
                y={H - 8}
                text-anchor="middle"
              >
                {d.day}
              </text>
            )}
          </g>
        );
      })}
      {props.average !== undefined && (
        <>
          <line
            class="mean"
            x1={left}
            x2={left + props.days.length * slot}
            y1={y(props.average)}
            y2={y(props.average)}
          />
          <text
            class="axis"
            x={left + props.days.length * slot + 6}
            y={y(props.average) + 4}
          >
            moyenne
          </text>
        </>
      )}
    </svg>
  );
}

/** Every copy of the month as a dot on a cost axis: outliers stand out. */
function CopyCostChart(props: { month: string }) {
  const { copies, meanMicroUsd, thresholdMicroUsd } = copyCosts(props.month);
  const W = 1100;
  const H = 150;
  const left = 16;
  const right = 16;
  const top = 26;
  const bottom = 28;
  const max = Math.max(
    ...copies.map((c) => c.costMicroUsd),
    thresholdMicroUsd * 1.2,
  );
  const x = (v: number) => left + (v / max) * (W - left - right);
  const band = H - top - bottom;
  const ticks = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1].filter(
    (t) => t * 1_000_000 <= max,
  );
  return (
    <svg
      class="chart wide"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Coût de chaque copie du mois"
    >
      <rect
        class="flag-zone"
        x={x(thresholdMicroUsd)}
        y={top - 8}
        width={W - right - x(thresholdMicroUsd)}
        height={band + 8}
      />
      {copies.map((c, i) => {
        const jitter = ((i * 2654435761) % 1000) / 1000;
        const flagged = c.costMicroUsd > thresholdMicroUsd;
        return (
          <circle
            class={flagged ? "copy-flag" : "copy"}
            cx={x(c.costMicroUsd).toFixed(1)}
            cy={(top + jitter * band).toFixed(1)}
            r={flagged ? 3.5 : 1.6}
          />
        );
      })}
      <line
        class="mean"
        x1={x(meanMicroUsd)}
        x2={x(meanMicroUsd)}
        y1={top - 10}
        y2={top + band}
      />
      <text
        class="axis strong"
        x={x(meanMicroUsd)}
        y={top - 14}
        text-anchor="middle"
      >
        moyenne {formatUsd(meanMicroUsd)} $
      </text>
      <text class="axis warn" x={x(thresholdMicroUsd) + 6} y={top - 14}>
        plus de 3 × la moyenne
      </text>
      <line
        class="zero"
        x1={left}
        x2={W - right}
        y1={top + band + 4}
        y2={top + band + 4}
      />
      {ticks.map((t) => (
        <text class="axis" x={x(t * 1_000_000)} y={H - 6} text-anchor="middle">
          {t === 0 ? "0" : `${String(t.toFixed(1)).replace(".", ",")} $`}
        </text>
      ))}
    </svg>
  );
}

function AlertList(props: {
  frame: Frame;
  clients: readonly ClientSummary[];
  limit: number;
}) {
  const alerts = alertsOf(props.clients);
  const shown = alerts.slice(0, props.limit);
  const rest = alerts.slice(props.limit);
  const item = (alert: (typeof alerts)[number]) => (
    <li class={`alert alert-${alert.level}`}>
      <a href={href(props.frame, alert.path)}>{alert.title}</a>
      <span class="muted">{alert.detail}</span>
    </li>
  );
  return (
    <section class="panel">
      <h2 class="panel-title">
        À traiter{" "}
        <span class="count">
          {alerts.filter((a) => a.level !== "info").length}
        </span>
      </h2>
      <ul class="alerts">{shown.map(item)}</ul>
      {rest.length > 0 && (
        <details class="more">
          <summary>{rest.length} autres points</summary>
          <ul class="alerts">{rest.map(item)}</ul>
        </details>
      )}
    </section>
  );
}

function invoiceTone(status: "paid" | "unpaid" | "overdue") {
  return status === "paid" ? "ok" : status === "overdue" ? "error" : "warn";
}

export const variantF: Variant = {
  key: "F",
  name: "Console épurée",

  overview(props) {
    const frame = props;
    const operator = operatorMonth(props.month);
    const history = operatorHistory();
    const previous =
      history[history.findIndex((m) => m.month === props.month) - 1];
    return (
      <Shell
        frame={frame}
        screen="overview"
        title="Vue d'ensemble"
        question={`Où en est ${monthLabel(props.month)} ?`}
        aside={<MonthPick frame={frame} path="/" month={props.month} />}
      >
        <Figures
          items={[
            {
              label: "Crédits facturés",
              value: euros(operator.revenueCents),
              note: `${formatCount(operator.copies)} copies`,
            },
            {
              label: "Coût fournisseurs",
              value: euros(operator.costCents),
              note: "au taux fictif",
            },
            {
              label: "Marge",
              value: euros(operator.marginCents),
              note: `${percent(operator.marginCents, operator.revenueCents)}${previous ? `, ${percent(previous.marginCents, previous.revenueCents)} en ${monthShort(previous.month)}` : ""}`,
              tone: "ok",
            },
          ]}
        />
        <div class="split-main">
          <ChartCard
            question="Les crédits facturés couvrent-ils largement le coût ?"
            answer={
              <>
                Oui : sur six mois, la marge reste entre{" "}
                {percent(
                  Math.min(
                    ...history.map((m) => m.marginCents / m.revenueCents),
                  ) * 1000,
                  1000,
                )}{" "}
                et{" "}
                {percent(
                  Math.max(
                    ...history.map((m) => m.marginCents / m.revenueCents),
                  ) * 1000,
                  1000,
                )}{" "}
                des crédits facturés. Juin est arrêté au {TODAY_DAY}.
              </>
            }
            legend={
              <>
                <Key tone="revenue">crédits facturés</Key>
                <Key tone="cost">coût fournisseurs</Key>
                <span class="muted">+ marge du mois au-dessus</span>
              </>
            }
          >
            <RevenueCostChart months={history} />
          </ChartCard>
          <AlertList frame={frame} clients={props.clients} limit={3} />
        </div>
      </Shell>
    );
  },

  clients(props) {
    const frame = props;
    const order = { alert: 0, watch: 1, ok: 2 };
    const sorted = [...props.clients].sort(
      (a, b) => order[a.health] - order[b.health],
    );
    return (
      <Shell
        frame={frame}
        screen="clients"
        title="Clients"
        question="Qui faut-il recharger ou relancer ?"
        aside={
          <a class="btn" href={href(frame, "/clients", { stub: "new-client" })}>
            Nouveau client
          </a>
        }
      >
        <section class="panel flush">
          <table class="table">
            <thead>
              <tr>
                <th>Client</th>
                <th class="num">Solde</th>
                <th>À zéro vers le</th>
                <th class="num">Impayé</th>
                <th class="num">Consommé en {monthShort(props.month)}</th>
                <th class="num">Marge</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((summary) => {
                const history = balanceHistory(summary.client.slug);
                return (
                  <tr>
                    <td>
                      <a
                        class="strong"
                        href={href(frame, `/clients/${summary.client.slug}`)}
                      >
                        {summary.client.name}
                      </a>{" "}
                      <Tag tone={HEALTH[summary.health].tone}>
                        {HEALTH[summary.health].label}
                      </Tag>
                    </td>
                    <td
                      class={`num${summary.balanceHundredths < 0 ? " neg" : ""}`}
                    >
                      {credits(summary.balanceHundredths, 0)}
                    </td>
                    <td class={history.zeroOn === null ? "neg" : undefined}>
                      {history.zeroOn !== null
                        ? dayLabel(history.zeroOn)
                        : `déjà négatif, depuis le ${dayLabel(history.negativeSince ?? TODAY)}`}
                    </td>
                    <td
                      class={`num${summary.unpaidCents > 0 ? " warn" : " muted"}`}
                    >
                      {summary.unpaidCents > 0
                        ? euros(summary.unpaidCents)
                        : "rien"}
                    </td>
                    <td class="num">{euros(summary.month.revenueCents)}</td>
                    <td class="num muted">
                      {percent(
                        summary.month.marginCents,
                        summary.month.revenueCents,
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
        <p class="footnote">
          « À zéro vers le » : au rythme des 30 derniers jours. La passerelle ne
          bloque jamais un client : un solde négatif est à refacturer.
        </p>
      </Shell>
    );
  },

  client(props) {
    const frame = props;
    const { summary } = props;
    const { client } = summary;
    const base = `/clients/${client.slug}`;
    const history = balanceHistory(client.slug);
    const open = summary.invoices.filter((i) => i.status !== "paid");
    const paid = summary.invoices.filter((i) => i.status === "paid");
    const pace = credits(history.dailyPace, 0);
    return (
      <Shell
        frame={frame}
        screen="clients"
        title={client.name}
        question="Quand sera-t-il à court de crédits, et que doit-il ?"
        crumb={{ label: "Clients", path: "/clients" }}
        aside={
          <>
            <a class="btn ghost" href={href(frame, base, { stub: "adjust" })}>
              Ajuster
            </a>
            <a class="btn primary" href={href(frame, base, { stub: "credit" })}>
              Vendre des crédits
            </a>
          </>
        }
      >
        <Figures
          items={[
            {
              label: "Solde",
              value: `${credits(summary.balanceHundredths, 0)} crédits`,
              note:
                history.zeroOn !== null
                  ? `à zéro vers le ${dayLabel(history.zeroOn)}`
                  : `négatif depuis le ${dayLabel(history.negativeSince ?? TODAY)}`,
              tone: summary.balanceHundredths < 0 ? "error" : undefined,
            },
            {
              label: "Impayé",
              value: euros(summary.unpaidCents),
              note:
                open.length === 0
                  ? "aucune facture ouverte"
                  : `${open.length} facture ouverte`,
              tone: summary.unpaidCents > 0 ? "warn" : undefined,
            },
            {
              label: "Tarif",
              value: `×${client.multiple} · ${euros(client.creditPriceCents)}`,
              note: `le crédit couvre ${euros(Math.round(client.creditPriceCents / client.multiple))} de coût`,
            },
          ]}
        />
        <div class="split-main">
          <ChartCard
            question="Quand le solde sera-t-il à zéro ?"
            answer={
              history.zeroOn !== null ? (
                <>
                  Au rythme des 30 derniers jours ({pace} crédits par jour),
                  vers le <strong>{dayLabel(history.zeroOn)}</strong>.
                </>
              ) : (
                <>
                  Il l'est déjà depuis le{" "}
                  <strong>{dayLabel(history.negativeSince ?? TODAY)}</strong> ;
                  il descend de {pace} crédits par jour.
                </>
              )
            }
            legend={
              <>
                <Key tone="balance">solde</Key>
                {history.zeroOn !== null && (
                  <Key tone="projection">projection</Key>
                )}
                <span class="muted">les sauts sont les achats de crédits</span>
              </>
            }
          >
            <BalanceChart slug={client.slug} />
          </ChartCard>
          <ChartCard
            question="Consomme-t-il de plus en plus ?"
            answer={
              <>
                {credits(summary.history.at(-2)?.creditsHundredths ?? 0, 0)}{" "}
                crédits en mai ; {credits(summary.month.creditsHundredths, 0)}{" "}
                en juin au {TODAY_DAY}.
              </>
            }
          >
            <CreditsMonthChart summary={summary} />
          </ChartCard>
        </div>

        <section class="panel flush">
          <h2 class="panel-title pad">Factures ouvertes</h2>
          {open.length === 0 ? (
            <p class="muted pad">Toutes les factures sont payées.</p>
          ) : (
            <table class="table">
              <tbody>
                {open.map((invoice) => (
                  <tr>
                    <td class="strong">{invoice.number}</td>
                    <td>
                      <Tag tone={invoiceTone(invoice.status)}>
                        {INVOICE_STATUS_LABELS[invoice.status]}
                      </Tag>
                    </td>
                    <td class="num">{euros(invoice.amountCents)}</td>
                    <td class="muted">échéance le {dayLabel(invoice.dueOn)}</td>
                    <td class="muted">
                      {invoice.reminders.length === 0
                        ? "pas encore relancée"
                        : `${invoice.reminders.length} relances, la dernière le ${dayLabel(invoice.reminders.at(-1) ?? "")}`}
                    </td>
                    <td class="actions">
                      <a
                        class="btn small"
                        href={href(frame, base, { stub: "remind" })}
                      >
                        Relancer
                      </a>
                      <a
                        class="btn small ghost"
                        href={href(frame, base, { stub: "paid" })}
                      >
                        Payée
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <details class="panel fold">
          <summary>
            Factures payées <span class="count">{paid.length}</span>
          </summary>
          <table class="table">
            <tbody>
              {paid.map((invoice) => (
                <tr>
                  <td class="strong">{invoice.number}</td>
                  <td class="num">
                    {credits(invoice.creditsHundredths, 0)} crédits
                  </td>
                  <td class="num">{euros(invoice.amountCents)}</td>
                  <td class="muted">
                    payée le {dayLabel(invoice.paidOn ?? "")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <details class="panel fold">
          <summary>
            Mouvements de crédits{" "}
            <span class="count">{props.ledger.length}</span>
          </summary>
          <table class="table">
            <tbody>
              {props.ledger.map((move) => (
                <tr>
                  <td class="muted nowrap">{dayLabel(move.on)}</td>
                  <td>{LEDGER_KIND_LABELS[move.kind]}</td>
                  <td class="muted">{move.label}</td>
                  <td class={`num${move.creditsHundredths > 0 ? " pos" : ""}`}>
                    {signedCredits(move.creditsHundredths)}
                  </td>
                  <td
                    class={`num${move.balanceHundredths < 0 ? " neg" : " muted"}`}
                  >
                    {credits(move.balanceHundredths)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <details class="panel fold">
          <summary>
            Relevé de {monthLabel(props.month)}, par copie{" "}
            <span class="count">{formatCount(props.statement.length)}</span>
          </summary>
          <p class="pad muted">
            Seule la dernière tentative d'une copie est facturée.{" "}
            <a
              href={href(frame, base, {
                month: props.month,
                stub: "statement",
              })}
            >
              Exporter le relevé
            </a>
          </p>
          <table class="table">
            <thead>
              <tr>
                <th>Référence de copie</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Crédits</th>
                <th class="num">Montant</th>
                <th>Dernier appel</th>
              </tr>
            </thead>
            <tbody>
              {props.statement.slice(0, 12).map((line) => (
                <tr>
                  <td class="mono">{line.copy.copyRef}</td>
                  <td class="mono muted">{line.copy.app}</td>
                  <td
                    class={`num${line.copy.attempts > 1 ? " warn" : " muted"}`}
                  >
                    {line.copy.attempts}
                  </td>
                  <td class="num">{credits(line.creditsHundredths)}</td>
                  <td class="num">{euros(line.amountCents)}</td>
                  <td class="muted mono">
                    {line.copy.lastCallAt.slice(0, 16).replace("T", " ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <details class="panel fold">
          <summary>Apps et clés</summary>
          <table class="table">
            <tbody>
              {client.apps.map((app) => {
                const key = props.keys.find(
                  (k) => k.app === app.app && k.revokedAt === null,
                );
                return (
                  <tr>
                    <td class="mono">{app.app}</td>
                    <td class="muted">
                      {app.billed ? "facturée" : "non facturée (préproduction)"}
                    </td>
                    <td class="muted">
                      {key ? `clé n° ${key.id}` : "sans clé"}
                    </td>
                    <td class="muted">{client.contact}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </details>
      </Shell>
    );
  },

  usage(props) {
    const frame = props;
    const total = totalOf(props.usage.rows);
    const days = usageDays(props.month);
    const full = days.filter(
      (d) => !(props.month === CURRENT_MONTH && d.day === TODAY_DAY),
    );
    const meanDay =
      full.reduce((s, d) => s + d.costMicroUsd, 0) / Math.max(full.length, 1);
    const costs = copyCosts(props.month);
    const flagged = costs.copies
      .filter((c) => c.costMicroUsd > costs.thresholdMicroUsd)
      .sort((a, b) => b.costMicroUsd - a.costMicroUsd);
    const peakFailed = [...days].sort(
      (a, b) => b.failedCalls - a.failedCalls,
    )[0];
    const firstUnpriced = days.find((d) => d.callsWithoutPrice > 0);
    const apps = totalsBy(props.usage.rows, (row) => row.app);
    const models = totalsBy(
      props.usage.rows,
      (row) => `${row.provider}\u0000${row.model ?? ""}`,
    );
    return (
      <Shell
        frame={frame}
        screen="usage"
        title="Consommation"
        question="Où part le coût ce mois-ci, et qu'est-ce qui sort de l'ordinaire ?"
        aside={
          <>
            <MonthPick frame={frame} path="/usage" month={props.month} />
            <a
              class="btn ghost"
              href={href(frame, "/usage", {
                month: props.month,
                stub: "export",
              })}
            >
              Exporter
            </a>
          </>
        }
      >
        <Figures
          items={[
            {
              label: "Coût fournisseurs",
              value: `${formatUsd(total.costMicroUsd)} $`,
              note: `${formatCount(total.calls)} appels`,
            },
            {
              label: "Coût moyen par copie",
              value: `${formatUsd(costs.meanMicroUsd)} $`,
              note: `${formatCount(costs.copies.length)} copies`,
            },
            {
              label: "En échec",
              value: formatCount(total.failedCalls),
              note: percent(total.failedCalls, total.calls, 1),
            },
            {
              label: "Sans prix",
              value: formatCount(total.callsWithoutPrice),
              note: "comptés sans coût",
              tone: total.callsWithoutPrice > 0 ? "warn" : undefined,
            },
          ]}
        />
        <div class="split-even">
          <ChartCard
            question="Combien coûte chaque jour ?"
            answer={
              <>
                {formatUsd(Math.round(meanDay))} $ par jour en moyenne ; les
                week-ends, en pâle, sont calmes.
              </>
            }
          >
            <DaysChart
              days={days}
              month={props.month}
              value={(d) => d.costMicroUsd}
              tone="cost-day"
              ariaLabel="Coût fournisseurs par jour"
              label={(v) => `${formatUsd(v).replace(/,\d+$/, "")} $`}
              average={meanDay}
            />
          </ChartCard>
          <ChartCard
            question="Les échecs et les appels sans prix augmentent-ils ?"
            answer={
              <>
                Pic d'échecs le {peakFailed?.day} ({peakFailed?.failedCalls}{" "}
                appels).
                {firstUnpriced !== undefined && (
                  <>
                    {" "}
                    Appels sans prix depuis le {firstUnpriced.day} : un modèle
                    manque à la grille.
                  </>
                )}
              </>
            }
            legend={
              <>
                <Key tone="failed">en échec</Key>
                <Key tone="unpriced">sans prix</Key>
              </>
            }
          >
            <DaysChart
              days={days}
              month={props.month}
              value={(d) => d.failedCalls}
              tone="failed"
              ariaLabel="Appels en échec par jour"
              label={(v) => formatCount(v)}
              height={120}
            />
            <DaysChart
              days={days}
              month={props.month}
              value={(d) => d.callsWithoutPrice}
              tone="unpriced"
              ariaLabel="Appels sans prix par jour"
              label={(v) => formatCount(v)}
              height={90}
              showValues
            />
          </ChartCard>
        </div>
        <ChartCard
          question="Des copies coûtent-elles anormalement cher ?"
          answer={
            <>
              {flagged.length} copies sur {formatCount(costs.copies.length)}{" "}
              dépassent trois fois le coût moyen (
              {formatUsd(costs.thresholdMicroUsd)} $). Une copie est un point.
            </>
          }
        >
          <CopyCostChart month={props.month} />
          <details class="fold-inline">
            <summary>Voir les {flagged.length} copies</summary>
            <table class="table">
              <thead>
                <tr>
                  <th>Référence de copie</th>
                  <th>App</th>
                  <th class="num">Tentatives</th>
                  <th class="num">Coût</th>
                  <th>Pourquoi</th>
                </tr>
              </thead>
              <tbody>
                {flagged.map((copy) => (
                  <tr>
                    <td class="mono">{copy.copyRef}</td>
                    <td class="mono muted">{copy.app}</td>
                    <td class={`num${copy.attempts > 1 ? " warn" : ""}`}>
                      {copy.attempts}
                    </td>
                    <td class="num">{formatUsd(copy.costMicroUsd)} $</td>
                    <td class="muted">
                      {copy.attempts > 1
                        ? "plusieurs tentatives"
                        : "une seule tentative, très consommatrice"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </ChartCard>

        <details class="panel fold">
          <summary>Par app et par modèle</summary>
          <table class="table">
            <thead>
              <tr>
                <th>App</th>
                <th class="num">Appels</th>
                <th class="num">En échec</th>
                <th class="num">Coût</th>
              </tr>
            </thead>
            <tbody>
              {apps.map(({ key, totals }) => (
                <tr>
                  <td class="mono">{key}</td>
                  <td class="num">{formatCount(totals.calls)}</td>
                  <td class="num muted">{formatCount(totals.failedCalls)}</td>
                  <td class="num">{formatUsd(totals.costMicroUsd)} $</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table class="table">
            <thead>
              <tr>
                <th>Modèle</th>
                <th class="num">Tokens en entrée</th>
                <th class="num">Tokens en sortie</th>
                <th class="num">Pages</th>
                <th class="num">Coût</th>
              </tr>
            </thead>
            <tbody>
              {models.map(({ key, totals }) => {
                const [provider, model] = key.split("\u0000");
                return (
                  <tr>
                    <td>
                      <span class="muted">
                        {PROVIDER_LABELS[provider as Provider]}
                      </span>{" "}
                      <span class="mono">{model}</span>
                      {totals.callsWithoutPrice > 0 && (
                        <Tag tone="warn">sans prix</Tag>
                      )}
                    </td>
                    <td class="num muted">{formatCount(totals.inputTokens)}</td>
                    <td class="num muted">
                      {formatCount(totals.outputTokens)}
                    </td>
                    <td class="num muted">{formatCount(totals.units)}</td>
                    <td class="num">{formatUsd(totals.costMicroUsd)} $</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </details>
        <details class="panel fold" id="copies" open={props.ref !== null}>
          <summary>Chercher une copie</summary>
          <form method="get" action="/usage" class="pad">
            <input type="hidden" name="variant" value={frame.variant} />
            <input type="hidden" name="month" value={props.month} />
            <input
              class="field"
              name="ref"
              value={props.ref ?? ""}
              placeholder="Tout ou partie d'une référence de copie"
            />
          </form>
          <table class="table">
            <thead>
              <tr>
                <th>Référence de copie</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Appels</th>
                <th class="num">Coût</th>
                <th>Dernier appel</th>
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.slice(0, 10).map((copy) => (
                <tr>
                  <td class="mono">{copy.copyRef}</td>
                  <td class="mono muted">{copy.app}</td>
                  <td class="num">{copy.attempts}</td>
                  <td class="num">{copy.calls}</td>
                  <td class="num">{formatUsd(copy.costMicroUsd)} $</td>
                  <td class="mono muted">
                    {copy.lastCallAt.slice(0, 16).replace("T", " ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <p class="footnote">
          Aucun contenu n'est conservé : seules les métadonnées des appels le
          sont.
        </p>
      </Shell>
    );
  },

  keys(props) {
    const frame = props;
    const active = props.keys.filter((k) => k.revokedAt === null);
    const revoked = props.keys.filter((k) => k.revokedAt !== null);
    const clientOf = (app: string) =>
      props.clients.find((c) => c.apps.some((a) => a.app === app));
    return (
      <Shell
        frame={frame}
        screen="keys"
        title="Clés d'app"
        question="Quelles apps peuvent appeler la passerelle ?"
        aside={
          <a class="btn primary" href={href(frame, "/keys", { created: "1" })}>
            Nouvelle clé
          </a>
        }
      >
        {props.created !== null && (
          <section class="panel once">
            <h2 class="panel-title">
              Clé n° {props.created.id} pour{" "}
              <span class="mono">{props.created.app}</span>{" "}
              <Tag tone="warn">affichée une seule fois</Tag>
            </h2>
            <p class="secret mono">{props.created.key}</p>
            <p class="row">
              <span class="btn primary">Copier</span>
              <a class="btn ghost" href={href(frame, "/keys")}>
                J'ai copié la clé
              </a>
              <span class="muted">
                La passerelle n'en garde qu'une empreinte.
              </span>
            </p>
          </section>
        )}
        {props.revoking !== null && (
          <section class="panel once danger">
            <h2 class="panel-title">
              Révoquer la clé n° {props.revoking.id} de{" "}
              <span class="mono">{props.revoking.app}</span> ?
            </h2>
            <p class="muted">
              Les appels qui la présentent seront refusés aussitôt.
            </p>
            <p class="row">
              <a class="btn danger" href={href(frame, "/keys")}>
                Révoquer
              </a>
              <a class="btn ghost" href={href(frame, "/keys")}>
                Annuler
              </a>
            </p>
          </section>
        )}
        <section class="panel flush">
          <table class="table">
            <thead>
              <tr>
                <th class="num">N°</th>
                <th>App</th>
                <th>Client</th>
                <th>Créée le</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {active.map((key) => (
                <tr>
                  <td class="num muted">{key.id}</td>
                  <td class="mono">{key.app}</td>
                  <td>
                    {clientOf(key.app)?.name ?? (
                      <span class="muted">aucun</span>
                    )}
                  </td>
                  <td class="muted">{dayLabel(key.createdAt)}</td>
                  <td class="actions">
                    <a
                      class="btn small ghost danger-text"
                      href={href(frame, "/keys", { revoke: String(key.id) })}
                    >
                      Révoquer
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <details class="panel fold">
          <summary>
            Clés révoquées <span class="count">{revoked.length}</span>
          </summary>
          <table class="table">
            <tbody>
              {revoked.map((key) => (
                <tr>
                  <td class="num muted">{key.id}</td>
                  <td class="mono">{key.app}</td>
                  <td class="muted">
                    révoquée le {dayLabel(key.revokedAt ?? "")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <p class="footnote">
          Rotation : créez la nouvelle clé, passez l'app dessus, puis révoquez
          l'ancienne.
        </p>
      </Shell>
    );
  },

  prices(props) {
    const frame = props;
    return (
      <Shell
        frame={frame}
        screen="prices"
        title="Grille de prix"
        question="À quel prix chaque appel est-il compté ?"
        aside={
          <span class="muted mono">
            {props.priceList.version} · USD · lecture seule
          </span>
        }
      >
        <section class="panel flush">
          <table class="table">
            <thead>
              <tr>
                <th>Modèle</th>
                <th class="num">Entrée</th>
                <th class="num">Entrée en cache</th>
                <th class="num">Sortie</th>
                <th class="num">Par page</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {props.priceList.models.map((price) => (
                <tr>
                  <td>
                    <span class="muted">{PROVIDER_LABELS[price.provider]}</span>{" "}
                    <span class="mono">{price.model}</span>
                  </td>
                  <td class="num">
                    {price.perMillionTokens
                      ? formatPrice(price.perMillionTokens.input)
                      : ""}
                  </td>
                  <td class="num muted">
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
                    {price.toConfirm ? (
                      <Tag tone="warn">à confirmer</Tag>
                    ) : (
                      <Tag tone="ok">confirmé</Tag>
                    )}
                  </td>
                </tr>
              ))}
              <tr>
                <td>
                  <span class="muted">Gemini (Vertex AI)</span>{" "}
                  <span class="mono">example-gemini-preview-model</span>
                </td>
                <td colspan={4} class="muted">
                  absent de la grille : ses appels sont comptés sans coût
                </td>
                <td>
                  <Tag tone="error">manquant</Tag>
                </td>
              </tr>
            </tbody>
          </table>
        </section>
        <p class="footnote">
          USD par million de tokens, ou par page ; « = » : au prix de l'entrée.
          La grille se modifie dans le fichier de l'opérateur, sous une nouvelle
          version.
        </p>
      </Shell>
    );
  },

  audit(props) {
    const frame = props;
    return (
      <Shell
        frame={frame}
        screen="audit"
        title="Journal"
        question="Qui a fait quoi dans l'admin, et le journal est-il intact ?"
        aside={
          props.chain.ok ? (
            <Tag tone="ok">chaîne intacte, {props.chain.entries} entrées</Tag>
          ) : (
            <Tag tone="error">chaîne rompue</Tag>
          )
        }
      >
        <section class="panel flush">
          <table class="table">
            <tbody>
              {props.entries.map((entry) => (
                <tr>
                  <td class="muted mono nowrap">
                    {entry.at.slice(0, 16).replace("T", " ")}
                  </td>
                  <td class="strong">
                    {AUDIT_LABELS[entry.action] ?? entry.action}
                  </td>
                  <td class={entry.actor === "anonymous" ? "neg" : "muted"}>
                    {ACTOR_LABELS[entry.actor] ?? entry.actor}
                  </td>
                  <td class="muted mono">
                    {Object.entries(entry.details)
                      .map(([k, v]) => `${k} ${v}`)
                      .join(" · ")}
                  </td>
                  <td class="muted mono num">n° {entry.seq}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <p class="footnote mono">
          Tête n° {props.head?.seq} · {props.head?.hash}
        </p>
      </Shell>
    );
  },

  security(props) {
    const frame = props;
    return (
      <Shell
        frame={frame}
        screen="security"
        title="Sécurité"
        question="Puis-je toujours me connecter si je perds un appareil ?"
        aside={<Tag tone="ok">vérification récente</Tag>}
      >
        <Figures
          items={[
            {
              label: "Passkeys",
              value: String(props.passkeys.length),
              note: "chez deux fournisseurs",
              tone: props.passkeys.length > 1 ? "ok" : "warn",
            },
            {
              label: "Codes de secours",
              value: `${props.recoveryCodesLeft} sur 10`,
              note: "inutilisés",
            },
          ]}
        />
        <section class="panel flush">
          <table class="table">
            <tbody>
              {props.passkeys.map((passkey) => (
                <tr>
                  <td class="strong">{passkey.name}</td>
                  <td class="muted">
                    ajoutée le {dayLabel(passkey.createdAt)}
                  </td>
                  <td class="muted">
                    dernier usage le {dayLabel(passkey.lastUsedAt ?? "")}
                  </td>
                  <td>
                    {passkey.backedUp ? (
                      <Tag tone="ok">synchronisée</Tag>
                    ) : (
                      <Tag tone="warn">locale</Tag>
                    )}
                  </td>
                  <td class="actions">
                    <a
                      class="btn small ghost danger-text"
                      href={href(frame, "/security")}
                    >
                      Retirer
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <p class="row">
          <a
            class="btn"
            href={href(frame, "/security", { stub: "add-passkey" })}
          >
            Ajouter une passkey
          </a>
          <a
            class="btn ghost"
            href={href(frame, "/security", { stub: "codes" })}
          >
            Nouveaux codes de secours
          </a>
        </p>
      </Shell>
    );
  },

  signIn(props) {
    const frame = props;
    return (
      <ProtoDocument
        frame={frame}
        title="Connexion"
        stylesheet="variant-f.css"
        headScript="theme.js"
        bodyClass="signin"
      >
        <main class="signin-box">
          <p class="brand">
            <span class="brand-mark" />
            metered
          </p>
          <h1>Connexion</h1>
          <p class="muted">Avec votre passkey.</p>
          <a class="btn primary wide" href={href(frame, "/")}>
            Se connecter avec une passkey
          </a>
          <details open={props.recoveryOpen}>
            <summary class="muted">Utiliser un code de secours</summary>
            <input class="field" placeholder="XXXX-XXXX-XXXX-XXXX" />
          </details>
          <p class="muted small">Prototype : la passkey n'est pas demandée.</p>
        </main>
      </ProtoDocument>
    );
  },
};

/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import { formatCount, formatPrice, formatUsd } from "../format";
import { PROVIDER_LABELS, totalOf, totalsBy } from "../usage-totals";
import {
  alertsOf,
  type ClientSummary,
  operatorHistory,
  operatorMonth,
} from "./prototype-data";
import {
  ACTOR_LABELS,
  AUDIT_LABELS,
  credits,
  dayLabel,
  euros,
  type Frame,
  href,
  INVOICE_STATUS_LABELS,
  monthLabel,
  monthNeighbours,
  monthShort,
  ProtoDocument,
  percent,
  signedCredits,
  type Variant,
} from "./prototype-frame";

// PROTOTYPE, throwaway. Variant D « Cartes »: a friendly SaaS. A top bar
// with pill tabs and icons, one card per client with a balance gauge, soft
// colours, rounded corners, timelines instead of tables where it reads
// better, modals for one-off states.

const ICONS: Record<string, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  people:
    "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 9a7 7 0 0 1 14 0zm15-9a3 3 0 1 0 0-6m2 15h3a6 6 0 0 0-5-5.9",
  chart: "M4 20V10m6 10V4m6 16v-7m6 7H2",
  key: "M15 7a4 4 0 1 1-3.9 4.9L3 20v-3l2-2h2v-2h2l2.1-2.1A4 4 0 0 1 15 7z",
  tag: "M3 12V4h8l10 10-8 8zM7.5 8.5h.01",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  shield: "M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z",
  bell: "M6 16V11a6 6 0 1 1 12 0v5l2 2H4zm4 4h4",
  plus: "M12 5v14M5 12h14",
  lock: "M6 11h12v10H6zM8 11V7a4 4 0 1 1 8 0v4",
  check: "M5 12l5 5L20 7",
  alert:
    "M12 8v5m0 4h.01M10.3 3.9 2 18a2 2 0 0 0 1.7 3h16.6A2 2 0 0 0 22 18L13.7 3.9a2 2 0 0 0-3.4 0z",
  info: "M12 11v6m0-10h.01M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20z",
  coin: "M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20zm0-15v10m-3-7.5h4.5a1.75 1.75 0 0 1 0 3.5h-3a1.75 1.75 0 0 0 0 3.5H15",
  fingerprint:
    "M12 11v3a8 8 0 0 1-2 5.3M8.5 7.5A5 5 0 0 1 17 11v2a12 12 0 0 1-1 4.8M7 11a5 5 0 0 1 .5-2M5 15.5A9 9 0 0 0 7 11m8 9.5a14 14 0 0 0 1-2.5M3.5 9A9 9 0 0 1 20 8m-.5 7.5A16 16 0 0 0 20 11",
};

function Icon(props: { name: string; size?: number }) {
  const size = props.size ?? 18;
  return (
    <svg
      class="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={ICONS[props.name] ?? ""} />
    </svg>
  );
}

const TABS = [
  { key: "overview", path: "/", label: "Accueil", icon: "home" },
  { key: "clients", path: "/clients", label: "Clients", icon: "people" },
  { key: "usage", path: "/usage", label: "Consommation", icon: "chart" },
  { key: "keys", path: "/keys", label: "Clés d'app", icon: "key" },
  { key: "prices", path: "/prices", label: "Prix", icon: "tag" },
  { key: "audit", path: "/audit", label: "Journal", icon: "list" },
  { key: "security", path: "/security", label: "Sécurité", icon: "shield" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

const CLIENT_HUES: Record<string, string> = {
  "atelier-nord": "violet",
  "cabinet-rive": "teal",
  "studio-lumen": "peach",
};

function Shell(props: {
  frame: Frame;
  tab: TabKey;
  title: string;
  children?: Child;
}) {
  const { frame } = props;
  return (
    <ProtoDocument frame={frame} title={props.title} stylesheet="variant-d.css">
      <header class="topbar">
        <a class="logo" href={href(frame, "/")}>
          <span class="logo-mark">m</span>
          metered
        </a>
        <nav class="pills">
          {TABS.map((tab) => (
            <a
              href={href(frame, tab.path)}
              aria-current={tab.key === props.tab ? "page" : undefined}
            >
              <Icon name={tab.icon} size={16} />
              {tab.label}
            </a>
          ))}
        </nav>
        <div class="me">
          <a class="bell" href={href(frame, "/")} title="À faire">
            <Icon name="bell" />
            <span class="bell-count">3</span>
          </a>
          <a
            class="avatar"
            href={href(frame, "/sign-in")}
            title="Se déconnecter"
          >
            OP
          </a>
        </div>
      </header>
      <main>
        {frame.stubNotice !== null && (
          <div class="toast">
            <Icon name="info" />
            <span>{frame.stubNotice}</span>
          </div>
        )}
        {props.children}
      </main>
    </ProtoDocument>
  );
}

function MonthSwitch(props: {
  frame: Frame;
  path: string;
  month: string;
  months: readonly string[];
}) {
  const { previous, next } = monthNeighbours(props.month, props.months);
  return (
    <div class="month-switch">
      {previous === null ? (
        <span class="round off">‹</span>
      ) : (
        <a
          class="round"
          href={href(props.frame, props.path, { month: previous })}
        >
          ‹
        </a>
      )}
      <span>{monthLabel(props.month)}</span>
      {next === null ? (
        <span class="round off">›</span>
      ) : (
        <a class="round" href={href(props.frame, props.path, { month: next })}>
          ›
        </a>
      )}
    </div>
  );
}

/** A ring: the part of a whole, with a label in the middle. */
function Gauge(props: {
  ratio: number;
  tone: string;
  value: string;
  caption: string;
  size?: number;
}) {
  const size = props.size ?? 140;
  const radius = size / 2 - 10;
  const circumference = 2 * Math.PI * radius;
  const ratio = Math.max(0, Math.min(1, props.ratio));
  return (
    <svg
      class={`gauge gauge-${props.tone}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={`${props.value} ${props.caption}`}
    >
      <circle class="gauge-track" cx={size / 2} cy={size / 2} r={radius} />
      <circle
        class="gauge-fill"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        stroke-dasharray={`${(circumference * ratio).toFixed(1)} ${circumference.toFixed(1)}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text class="gauge-value" x="50%" y="48%" text-anchor="middle">
        {props.value}
      </text>
      <text class="gauge-caption" x="50%" y="64%" text-anchor="middle">
        {props.caption}
      </text>
    </svg>
  );
}

function Donut(props: {
  parts: readonly { value: number; tone: string }[];
  size?: number;
}) {
  const size = props.size ?? 120;
  const radius = size / 2 - 12;
  const circumference = 2 * Math.PI * radius;
  const total = props.parts.reduce((s, p) => s + p.value, 0) || 1;
  let offset = 0;
  return (
    <svg
      class="donut"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      {props.parts.map((part) => {
        const length = (part.value / total) * circumference;
        const circle = (
          <circle
            class={`donut-${part.tone}`}
            cx={size / 2}
            cy={size / 2}
            r={radius}
            stroke-dasharray={`${Math.max(length - 3, 0).toFixed(1)} ${circumference.toFixed(1)}`}
            stroke-dashoffset={(-offset).toFixed(1)}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        );
        offset += length;
        return circle;
      })}
    </svg>
  );
}

function Bars(props: {
  values: readonly { label: string; value: number }[];
  highlight?: string;
  height?: number;
}) {
  const height = props.height ?? 90;
  const max = Math.max(...props.values.map((v) => v.value), 1);
  const width = props.values.length * 34;
  return (
    <svg
      class="bars"
      width={width}
      height={height + 18}
      viewBox={`0 0 ${width} ${height + 18}`}
      aria-hidden="true"
    >
      {props.values.map((v, i) => {
        const h = Math.max(4, (v.value / max) * height);
        return (
          <g class={v.label === props.highlight ? "on" : undefined}>
            <rect x={i * 34 + 6} y={height - h} width="22" height={h} rx="6" />
            <text x={i * 34 + 17} y={height + 14} text-anchor="middle">
              {v.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

const HEALTH = {
  ok: { label: "Tout va bien", tone: "mint", gauge: "mint" },
  watch: { label: "À surveiller", tone: "sun", gauge: "sun" },
  alert: { label: "À traiter", tone: "rose", gauge: "rose" },
} as const;

function Pill(props: { tone: string; children: Child }) {
  return <span class={`pill pill-${props.tone}`}>{props.children}</span>;
}

function initials(name: string): string {
  return name
    .split(" ")
    .map((part) => part[0])
    .join("")
    .slice(0, 2);
}

function ClientCard(props: {
  frame: Frame;
  summary: ClientSummary;
  month: string;
}) {
  const { summary, frame } = props;
  const { client } = summary;
  const health = HEALTH[summary.health];
  const unpaid = summary.invoices.find((i) => i.status !== "paid");
  return (
    <article
      class={`card client-card hue-${CLIENT_HUES[client.slug] ?? "violet"}`}
    >
      <header class="client-card-head">
        <span class="bubble">{initials(client.name)}</span>
        <div>
          <a
            class="client-card-name"
            href={href(frame, `/clients/${client.slug}`, {
              month: props.month,
            })}
          >
            {client.name}
          </a>
          <p class="soft">
            ×{client.multiple} · {euros(client.creditPriceCents)} le crédit
          </p>
        </div>
        <Pill tone={health.tone}>{health.label}</Pill>
      </header>
      <div class="client-card-body">
        <Gauge
          ratio={summary.balanceHundredths < 0 ? 1 : summary.monthsLeft / 3}
          tone={summary.balanceHundredths < 0 ? "rose" : health.gauge}
          value={credits(summary.balanceHundredths, 0)}
          caption="crédits"
        />
        <ul class="facts">
          <li>
            <span class="soft">Couverture</span>
            <strong>
              {summary.balanceHundredths < 0
                ? "épuisée"
                : `${summary.monthsLeft.toFixed(1).replace(".", ",")} mois`}
            </strong>
          </li>
          <li>
            <span class="soft">Consommé ce mois</span>
            <strong>{euros(summary.month.revenueCents)}</strong>
          </li>
          <li>
            <span class="soft">Marge</span>
            <strong class="mint-text">
              {euros(summary.month.marginCents)}{" "}
              <small>
                {percent(summary.month.marginCents, summary.month.revenueCents)}
              </small>
            </strong>
          </li>
        </ul>
      </div>
      <footer class="client-card-foot">
        {unpaid !== undefined ? (
          <>
            <span class="soft">
              Facture {unpaid.number} · {euros(unpaid.amountCents)} ·{" "}
              {unpaid.status === "overdue" ? "en retard" : "à payer"}
            </span>
            <a
              class="btn soft-btn"
              href={href(frame, `/clients/${client.slug}`, { stub: "remind" })}
            >
              Relancer
            </a>
          </>
        ) : (
          <>
            <span class="soft">Toutes les factures sont payées</span>
            <a
              class="btn soft-btn"
              href={href(frame, `/clients/${client.slug}`, { stub: "credit" })}
            >
              Vendre des crédits
            </a>
          </>
        )}
      </footer>
    </article>
  );
}

const LEVEL_ICON = { alert: "alert", watch: "bell", info: "info" } as const;
const LEVEL_TONE = { alert: "rose", watch: "sun", info: "sky" } as const;

const PROVIDER_TONES = {
  openai: "violet",
  gemini: "sky",
  mistral: "peach",
} as const;

export const variantD: Variant = {
  key: "D",
  name: "Cartes",

  overview(props) {
    const frame = props;
    const operator = operatorMonth(props.month);
    const history = operatorHistory();
    const alerts = alertsOf(props.clients);
    const total = totalOf(props.usage.rows);
    const providers = totalsBy(props.usage.rows, (row) => row.provider);
    const todo = alerts.filter((a) => a.level !== "info").length;
    return (
      <Shell frame={frame} tab="overview" title="Accueil">
        <section class="hello">
          <div>
            <h1>Bonjour</h1>
            <p class="lead">
              Trois clients, {todo} choses à regarder. Ce mois-ci,{" "}
              {euros(operator.revenueCents)} de crédits consommés et{" "}
              {euros(operator.marginCents)} de marge.
            </p>
          </div>
          <MonthSwitch
            frame={frame}
            path="/"
            month={props.month}
            months={props.months.map((m) => m.month)}
          />
        </section>

        <section class="cards three">
          {props.clients.map((summary) => (
            <ClientCard frame={frame} summary={summary} month={props.month} />
          ))}
        </section>

        <section class="cards three top">
          <article class="card">
            <h2>
              <Icon name="bell" /> À faire
            </h2>
            <ul class="todo">
              {alerts.map((alert) => (
                <li>
                  <span class={`todo-icon tone-${LEVEL_TONE[alert.level]}`}>
                    <Icon name={LEVEL_ICON[alert.level]} size={16} />
                  </span>
                  <div>
                    <a href={href(frame, alert.path)}>{alert.title}</a>
                    <p class="soft">{alert.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </article>
          <article class="card">
            <h2>
              <Icon name="coin" /> Le mois en euros
            </h2>
            <div class="money">
              <div>
                <p class="soft">Consommé</p>
                <p class="money-big">{euros(operator.revenueCents, 0)}</p>
              </div>
              <div>
                <p class="soft">Coût</p>
                <p class="money-big muted">{euros(operator.costCents, 0)}</p>
              </div>
              <div>
                <p class="soft">Marge</p>
                <p class="money-big mint-text">
                  {euros(operator.marginCents, 0)}
                </p>
              </div>
            </div>
            <Bars
              values={history.map((m) => ({
                label: monthShort(m.month),
                value: m.marginCents,
              }))}
              highlight={monthShort(props.month)}
            />
            <p class="soft">Marge des six derniers mois</p>
          </article>
          <article class="card">
            <h2>
              <Icon name="chart" /> Fournisseurs
            </h2>
            <div class="donut-row">
              <Donut
                parts={providers.map((p) => ({
                  value: p.totals.costMicroUsd,
                  tone: PROVIDER_TONES[p.key],
                }))}
              />
              <ul class="legend">
                {providers.map((p) => (
                  <li>
                    <span class={`dot tone-${PROVIDER_TONES[p.key]}`} />
                    {PROVIDER_LABELS[p.key]}
                    <strong>
                      {percent(p.totals.costMicroUsd, total.costMicroUsd)}
                    </strong>
                  </li>
                ))}
              </ul>
            </div>
            <p class="soft">
              {formatCount(total.calls)} appels, {formatUsd(total.costMicroUsd)}{" "}
              USD, {formatCount(total.failedCalls)} en échec.
            </p>
          </article>
        </section>
      </Shell>
    );
  },

  clients(props) {
    const frame = props;
    return (
      <Shell frame={frame} tab="clients" title="Clients">
        <section class="hello">
          <div>
            <h1>Clients</h1>
            <p class="lead">
              Le solde de chaque client, ce qu'il a consommé et ce qu'il vous
              rapporte.
            </p>
          </div>
          <MonthSwitch
            frame={frame}
            path="/clients"
            month={props.month}
            months={props.months}
          />
        </section>
        <section class="cards two">
          {props.clients.map((summary) => (
            <ClientCard frame={frame} summary={summary} month={props.month} />
          ))}
          <a
            class="card add-card"
            href={href(frame, "/clients", { stub: "new-client" })}
          >
            <span class="add-icon">
              <Icon name="plus" size={28} />
            </span>
            Ajouter un client
            <span class="soft">Nom, apps, tarif et prix du crédit</span>
          </a>
        </section>
      </Shell>
    );
  },

  client(props) {
    const frame = props;
    const { summary } = props;
    const { client } = summary;
    const base = `/clients/${client.slug}`;
    const health = HEALTH[summary.health];
    return (
      <Shell frame={frame} tab="clients" title={client.name}>
        <p class="back">
          <a href={href(frame, "/clients")}>‹ Tous les clients</a>
        </p>
        <section
          class={`card hero hue-${CLIENT_HUES[client.slug] ?? "violet"}`}
        >
          <Gauge
            ratio={summary.balanceHundredths < 0 ? 1 : summary.monthsLeft / 3}
            tone={summary.balanceHundredths < 0 ? "rose" : health.gauge}
            value={credits(summary.balanceHundredths, 0)}
            caption="crédits"
            size={170}
          />
          <div class="hero-text">
            <p>
              <Pill tone={health.tone}>{health.label}</Pill>
            </p>
            <h1>{client.name}</h1>
            <p class="lead">
              {summary.balanceHundredths < 0
                ? "Le solde est négatif : la passerelle continue de servir, c'est à vous de vendre des crédits."
                : `Le solde couvre environ ${summary.monthsLeft.toFixed(1).replace(".", ",")} mois de consommation.`}
            </p>
            <p class="row">
              <a
                class="btn primary"
                href={href(frame, base, { stub: "credit" })}
              >
                <Icon name="plus" size={16} /> Vendre des crédits
              </a>
              <a class="btn" href={href(frame, base, { stub: "adjust" })}>
                Ajuster le solde
              </a>
            </p>
          </div>
          <div class="hero-side">
            <p class="soft">Crédits consommés, six mois</p>
            <Bars
              values={summary.history.map((m) => ({
                label: monthShort(m.month),
                value: m.creditsHundredths,
              }))}
              highlight={monthShort(props.month)}
              height={110}
            />
          </div>
        </section>

        <section class="cards three">
          <article class="card tile">
            <p class="soft">Tarif</p>
            <p class="tile-big">×{client.multiple}</p>
            <p class="soft">le coût de chaque copie facturée</p>
          </article>
          <article class="card tile">
            <p class="soft">Prix du crédit</p>
            <p class="tile-big">{euros(client.creditPriceCents)}</p>
            <p class="soft">
              un crédit couvre{" "}
              {euros(Math.round(client.creditPriceCents / client.multiple))} de
              coût
            </p>
          </article>
          <article class="card tile">
            <p class="soft">Apps</p>
            <p class="chips">
              {client.apps.map((app) => {
                const key = props.keys.find(
                  (k) => k.app === app.app && k.revokedAt === null,
                );
                return (
                  <span class={`chip${app.billed ? "" : " chip-off"}`}>
                    {app.app}
                    <small>{key ? `clé ${key.id}` : "sans clé"}</small>
                  </span>
                );
              })}
            </p>
            <p class="soft">{client.contact}</p>
          </article>
        </section>

        <section class="cards two top">
          <article class="card">
            <h2>
              <Icon name="coin" /> Factures
            </h2>
            <ul class="invoices">
              {summary.invoices.map((invoice) => (
                <li>
                  <div>
                    <a href={href(frame, base, { stub: "invoice" })}>
                      {invoice.number}
                    </a>
                    <p class="soft">
                      {credits(invoice.creditsHundredths, 0)} crédits · émise le{" "}
                      {dayLabel(invoice.issuedOn)}
                    </p>
                    {invoice.reminders.length > 0 && (
                      <p class="soft">
                        {invoice.reminders.length === 1
                          ? "Une relance"
                          : `${invoice.reminders.length} relances`}
                        , la dernière le{" "}
                        {dayLabel(invoice.reminders.at(-1) ?? "")}
                      </p>
                    )}
                  </div>
                  <div class="invoice-right">
                    <strong>{euros(invoice.amountCents)}</strong>
                    <Pill
                      tone={
                        invoice.status === "paid"
                          ? "mint"
                          : invoice.status === "overdue"
                            ? "rose"
                            : "sun"
                      }
                    >
                      {INVOICE_STATUS_LABELS[invoice.status]}
                    </Pill>
                    {invoice.status !== "paid" && (
                      <span class="row">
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
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </article>
          <article class="card">
            <h2>
              <Icon name="list" /> Mouvements de crédits
            </h2>
            <ol class="timeline">
              {props.ledger.map((move) => (
                <li class={`move move-${move.kind}`}>
                  <span class="move-dot" />
                  <div>
                    <p>{move.label}</p>
                    <p class="soft">{dayLabel(move.on)}</p>
                  </div>
                  <div class="move-right">
                    <strong
                      class={
                        move.creditsHundredths > 0 ? "mint-text" : undefined
                      }
                    >
                      {signedCredits(move.creditsHundredths, 0)}
                    </strong>
                    <span
                      class={`soft${move.balanceHundredths < 0 ? " rose-text" : ""}`}
                    >
                      solde {credits(move.balanceHundredths, 0)}
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          </article>
        </section>

        <details class="card statement" open>
          <summary>
            <h2>
              <Icon name="chart" /> Relevé de {monthLabel(props.month)}
            </h2>
            <span class="soft">
              {formatCount(props.statement.length)} copies ·{" "}
              {credits(summary.month.creditsHundredths, 0)} crédits ·{" "}
              {euros(summary.month.revenueCents)}
            </span>
            <MonthSwitch
              frame={frame}
              path={base}
              month={props.month}
              months={props.months}
            />
            <a
              class="btn small ghost"
              href={href(frame, base, {
                month: props.month,
                stub: "statement",
              })}
            >
              Télécharger
            </a>
          </summary>
          <table class="soft-table">
            <thead>
              <tr>
                <th>Copie</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Crédits</th>
                <th class="num">Montant</th>
                <th>Le</th>
              </tr>
            </thead>
            <tbody>
              {props.statement.slice(0, 8).map((line) => (
                <tr>
                  <td>
                    <code>{line.copy.copyRef.slice(0, 12)}…</code>
                  </td>
                  <td>{line.copy.app}</td>
                  <td class="num">
                    {line.copy.attempts > 1 ? (
                      <Pill tone="sun">{line.copy.attempts}</Pill>
                    ) : (
                      line.copy.attempts
                    )}
                  </td>
                  <td class="num">{credits(line.creditsHundredths)}</td>
                  <td class="num">{euros(line.amountCents)}</td>
                  <td>{dayLabel(line.copy.lastCallAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p class="soft center">
            et {formatCount(props.statement.length - 8)} autres copies dans le
            relevé téléchargé
          </p>
        </details>
      </Shell>
    );
  },

  usage(props) {
    const frame = props;
    const total = totalOf(props.usage.rows);
    const providers = totalsBy(props.usage.rows, (row) => row.provider);
    const apps = totalsBy(props.usage.rows, (row) => row.app).sort(
      (a, b) => b.totals.costMicroUsd - a.totals.costMicroUsd,
    );
    const maxApp = Math.max(...apps.map((a) => a.totals.costMicroUsd), 1);
    const months = [...props.months].reverse();
    return (
      <Shell frame={frame} tab="usage" title="Consommation">
        <section class="hello">
          <div>
            <h1>Consommation</h1>
            <p class="lead">
              {formatCount(total.calls)} appels et{" "}
              {formatUsd(total.costMicroUsd)} USD de coût en{" "}
              {monthLabel(props.month)}.
            </p>
          </div>
          <div class="row">
            <MonthSwitch
              frame={frame}
              path="/usage"
              month={props.month}
              months={props.months.map((m) => m.month)}
            />
            <a
              class="btn"
              href={href(frame, "/usage", {
                month: props.month,
                stub: "export",
              })}
            >
              Exporter
            </a>
          </div>
        </section>
        <section class="cards four">
          {providers.map((p) => (
            <article class={`card stat tone-card-${PROVIDER_TONES[p.key]}`}>
              <p class="soft">{PROVIDER_LABELS[p.key]}</p>
              <p class="tile-big">{formatUsd(p.totals.costMicroUsd)}</p>
              <p class="soft">
                USD · {formatCount(p.totals.calls)} appels ·{" "}
                {formatCount(p.totals.failedCalls)} en échec
              </p>
            </article>
          ))}
          <article class="card stat tone-card-rose">
            <p class="soft">Sans prix</p>
            <p class="tile-big">{formatCount(total.callsWithoutPrice)}</p>
            <p class="soft">
              appels dont le modèle manque à la grille ·{" "}
              <a href={href(frame, "/prices")}>voir</a>
            </p>
          </article>
        </section>
        <section class="cards two">
          <article class="card">
            <h2>
              <Icon name="people" /> Par app
            </h2>
            <ul class="hbars">
              {apps.map(({ key, totals }) => {
                const client = props.clients.find((c) =>
                  c.apps.some((a) => a.app === key),
                );
                return (
                  <li>
                    <div class="hbar-head">
                      <span>
                        {key}
                        {client === undefined && (
                          <Pill tone="sun">sans client</Pill>
                        )}
                      </span>
                      <strong>{formatUsd(totals.costMicroUsd)}</strong>
                    </div>
                    <svg
                      class="hbar"
                      width="100%"
                      height="10"
                      viewBox="0 0 100 10"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <rect
                        class="hbar-track"
                        x="0"
                        y="0"
                        width="100"
                        height="10"
                      />
                      <rect
                        class={`tone-fill-${CLIENT_HUES[client?.slug ?? ""] ?? "sun"}`}
                        x="0"
                        y="0"
                        width={Math.max(
                          2,
                          (totals.costMicroUsd / maxApp) * 100,
                        ).toFixed(1)}
                        height="10"
                      />
                    </svg>
                  </li>
                );
              })}
            </ul>
          </article>
          <article class="card">
            <h2>
              <Icon name="chart" /> Six mois
            </h2>
            <Bars
              values={months.map((m) => ({
                label: monthShort(m.month),
                value: m.costMicroUsd,
              }))}
              highlight={monthShort(props.month)}
              height={150}
            />
            <p class="soft">Coût fournisseurs par mois, en USD</p>
          </article>
        </section>
        <article class="card" id="copies">
          <h2>
            <Icon name="list" /> Copies récentes
          </h2>
          <form method="get" action="/usage" class="search">
            <input type="hidden" name="variant" value={frame.variant} />
            <input type="hidden" name="month" value={props.month} />
            <input
              name="ref"
              value={props.ref ?? ""}
              placeholder="Chercher une référence de copie…"
            />
          </form>
          <table class="soft-table">
            <thead>
              <tr>
                <th>Copie</th>
                <th>App</th>
                <th class="num">Tentatives</th>
                <th class="num">Appels</th>
                <th class="num">Coût (USD)</th>
                <th>Dernier appel</th>
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.slice(0, 8).map((copy) => (
                <tr>
                  <td>
                    <code>{copy.copyRef}</code>
                  </td>
                  <td>{copy.app}</td>
                  <td class="num">
                    {copy.attempts > 1 ? (
                      <Pill tone="sun">{copy.attempts}</Pill>
                    ) : (
                      copy.attempts
                    )}
                  </td>
                  <td class="num">{copy.calls}</td>
                  <td class="num">{formatUsd(copy.costMicroUsd)}</td>
                  <td>{copy.lastCallAt.slice(0, 16).replace("T", " ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </article>
      </Shell>
    );
  },

  keys(props) {
    const frame = props;
    const active = props.keys.filter((k) => k.revokedAt === null);
    const revoked = props.keys.filter((k) => k.revokedAt !== null);
    return (
      <Shell frame={frame} tab="keys" title="Clés d'app">
        <section class="hello">
          <div>
            <h1>Clés d'app</h1>
            <p class="lead">
              Une clé par app et par environnement. Pour changer de clé, créez
              la nouvelle avant de révoquer l'ancienne.
            </p>
          </div>
          <a class="btn primary" href={href(frame, "/keys", { created: "1" })}>
            <Icon name="plus" size={16} /> Nouvelle clé
          </a>
        </section>
        <section class="cards three">
          {active.map((key) => {
            const client = props.clients.find((c) =>
              c.apps.some((a) => a.app === key.app),
            );
            const env = key.app.endsWith("-prod")
              ? "production"
              : key.app.endsWith("-preprod")
                ? "préproduction"
                : "interne";
            return (
              <article
                class={`card key-card hue-${CLIENT_HUES[client?.slug ?? ""] ?? "sun"}`}
              >
                <header>
                  <span class="bubble small">
                    <Icon name="key" size={16} />
                  </span>
                  <div>
                    <p class="key-app">{key.app}</p>
                    <p class="soft">{client?.name ?? "Sans client"}</p>
                  </div>
                  <Pill tone={env === "production" ? "violet" : "sky"}>
                    {env}
                  </Pill>
                </header>
                <p class="soft">
                  Clé n° {key.id}, créée le {dayLabel(key.createdAt)}
                </p>
                <footer>
                  <Pill tone="mint">active</Pill>
                  <a
                    class="btn small ghost danger"
                    href={href(frame, "/keys", { revoke: String(key.id) })}
                  >
                    Révoquer
                  </a>
                </footer>
              </article>
            );
          })}
        </section>
        <p class="soft">
          Révoquées :{" "}
          {revoked
            .map(
              (k) => `n° ${k.id} (${k.app}, le ${dayLabel(k.revokedAt ?? "")})`,
            )
            .join(", ")}
          .
        </p>
        {(props.created !== null || props.revoking !== null) && (
          <div class="modal-backdrop">
            {props.created !== null && (
              <div class="modal">
                <span class="modal-icon tone-sun">
                  <Icon name="lock" size={26} />
                </span>
                <h2>Votre nouvelle clé</h2>
                <p class="lead">
                  Pour <strong>{props.created.app}</strong>, n°{" "}
                  {props.created.id}.
                </p>
                <p class="key-box">
                  <code>{props.created.key}</code>
                </p>
                <p class="warn-box">
                  <Icon name="alert" size={16} /> Elle n'est affichée qu'une
                  seule fois. Copiez-la maintenant : la passerelle n'en garde
                  qu'une empreinte.
                </p>
                <p class="row center">
                  <span class="btn primary">Copier la clé</span>
                  <a class="btn" href={href(frame, "/keys")}>
                    C'est fait
                  </a>
                </p>
              </div>
            )}
            {props.revoking !== null && (
              <div class="modal">
                <span class="modal-icon tone-rose">
                  <Icon name="alert" size={26} />
                </span>
                <h2>Révoquer cette clé ?</h2>
                <p class="lead">
                  Les appels de <strong>{props.revoking.app}</strong> qui
                  présentent la clé n° {props.revoking.id} seront refusés
                  aussitôt.
                </p>
                <p class="row center">
                  <a class="btn danger-fill" href={href(frame, "/keys")}>
                    Révoquer
                  </a>
                  <a class="btn" href={href(frame, "/keys")}>
                    Annuler
                  </a>
                </p>
              </div>
            )}
          </div>
        )}
      </Shell>
    );
  },

  prices(props) {
    const frame = props;
    const byProvider = totalsByProvider(props.priceList.models);
    return (
      <Shell frame={frame} tab="prices" title="Grille de prix">
        <section class="hello">
          <div>
            <h1>Grille de prix</h1>
            <p class="lead">
              Version {props.priceList.version}, en dollars. Pour la changer,
              modifiez le fichier de l'opérateur puis redémarrez la passerelle.
            </p>
          </div>
          <Pill tone="sun">
            {props.priceList.models.filter((m) => m.toConfirm).length} prix à
            confirmer
          </Pill>
        </section>
        <section class="cards three">
          {byProvider.map(([provider, models]) => (
            <article class={`card tone-card-${PROVIDER_TONES[provider]}`}>
              <h2>{PROVIDER_LABELS[provider]}</h2>
              <ul class="price-list">
                {models.map((price) => (
                  <li>
                    <p class="key-app">{price.model}</p>
                    <p class="price-line">
                      {price.perMillionTokens ? (
                        <>
                          <span>
                            entrée{" "}
                            <strong>
                              {formatPrice(price.perMillionTokens.input)}
                            </strong>
                          </span>
                          {price.perMillionTokens.cachedInput !== undefined && (
                            <span>
                              cache{" "}
                              <strong>
                                {formatPrice(
                                  price.perMillionTokens.cachedInput,
                                )}
                              </strong>
                            </span>
                          )}
                          <span>
                            sortie{" "}
                            <strong>
                              {formatPrice(price.perMillionTokens.output)}
                            </strong>
                          </span>
                          <span class="soft">par million de tokens</span>
                        </>
                      ) : (
                        <span>
                          <strong>
                            {formatPrice(price.perUnit?.price ?? 0)}
                          </strong>{" "}
                          par page
                        </span>
                      )}
                    </p>
                    <p class="soft">
                      relevé le {dayLabel(price.checkedOn)}{" "}
                      {price.toConfirm && <Pill tone="sun">à confirmer</Pill>}
                    </p>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </section>
      </Shell>
    );
  },

  audit(props) {
    const frame = props;
    const iconOf = (action: string) =>
      action.startsWith("app_key")
        ? "key"
        : action.startsWith("invoice") || action.startsWith("ledger")
          ? "coin"
          : action.startsWith("client")
            ? "people"
            : action.includes("failed")
              ? "alert"
              : "shield";
    return (
      <Shell frame={frame} tab="audit" title="Journal">
        <section class="hello">
          <div>
            <h1>Journal</h1>
            <p class="lead">
              Tout ce qui s'est passé dans l'admin, du plus récent au plus
              ancien.
            </p>
          </div>
          <Pill tone={props.chain.ok ? "mint" : "rose"}>
            <Icon name="check" size={14} />{" "}
            {props.chain.ok
              ? `chaîne intacte, ${props.chain.entries} entrées`
              : "chaîne rompue"}
          </Pill>
        </section>
        <article class="card">
          <ol class="feed">
            {props.entries.map((entry) => (
              <li>
                <span
                  class={`feed-icon tone-${entry.actor === "anonymous" ? "rose" : entry.actor === "console" ? "sun" : "violet"}`}
                >
                  <Icon name={iconOf(entry.action)} size={16} />
                </span>
                <div>
                  <p>
                    <strong>
                      {AUDIT_LABELS[entry.action] ?? entry.action}
                    </strong>{" "}
                    {Object.entries(entry.details).map(([k, v]) => (
                      <span class="chip tiny">
                        {k} {String(v)}
                      </span>
                    ))}
                  </p>
                  <p class="soft">
                    {ACTOR_LABELS[entry.actor] ?? entry.actor} ·{" "}
                    {dayLabel(entry.at)} à {entry.at.slice(11, 16)} · n°{" "}
                    {entry.seq} · <code>{entry.hash.slice(0, 8)}</code>
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </article>
      </Shell>
    );
  },

  security(props) {
    const frame = props;
    return (
      <Shell frame={frame} tab="security" title="Sécurité">
        <section class="hello">
          <div>
            <h1>Sécurité</h1>
            <p class="lead">Vos passkeys et vos codes de secours.</p>
          </div>
          <Pill tone="mint">
            <Icon name="check" size={14} /> Vérifiée il y a 1 minute
          </Pill>
        </section>
        <section class="cards three">
          {props.passkeys.map((passkey) => (
            <article class="card device">
              <span class="bubble">
                <Icon name="fingerprint" size={22} />
              </span>
              <h2>{passkey.name}</h2>
              <p class="soft">Ajoutée le {dayLabel(passkey.createdAt)}</p>
              <p class="soft">
                Dernier usage le {dayLabel(passkey.lastUsedAt ?? "")}
              </p>
              <p class="row">
                {passkey.backedUp && <Pill tone="mint">synchronisée</Pill>}
                <a
                  class="btn small ghost danger"
                  href={href(frame, "/security")}
                >
                  Retirer
                </a>
              </p>
            </article>
          ))}
          <a
            class="card add-card"
            href={href(frame, "/security", { stub: "add-passkey" })}
          >
            <span class="add-icon">
              <Icon name="plus" size={28} />
            </span>
            Ajouter une passkey
            <span class="soft">Gardez-en deux, chez deux fournisseurs</span>
          </a>
        </section>
        <article class="card">
          <h2>
            <Icon name="lock" /> Codes de secours
          </h2>
          <p class="dots">
            {Array.from({ length: 10 }, (_, i) => (
              <span class={i < props.recoveryCodesLeft ? "on" : undefined} />
            ))}
          </p>
          <p class="soft">
            {props.recoveryCodesLeft} codes sur 10 encore utilisables.{" "}
            <a href={href(frame, "/security", { stub: "codes" })}>
              En générer de nouveaux
            </a>
          </p>
        </article>
      </Shell>
    );
  },

  signIn(props) {
    const frame = props;
    return (
      <ProtoDocument
        frame={frame}
        title="Connexion"
        stylesheet="variant-d.css"
        bodyClass="signin"
      >
        <span class="blob blob-1" />
        <span class="blob blob-2" />
        <span class="blob blob-3" />
        <main class="signin-card card">
          <span class="logo-mark big">m</span>
          <h1>Bon retour</h1>
          <p class="lead">
            Connectez-vous à l'admin de metered avec votre passkey.
          </p>
          <a class="btn primary wide" href={href(frame, "/")}>
            <Icon name="fingerprint" size={20} /> Se connecter avec une passkey
          </a>
          <details open={props.recoveryOpen}>
            <summary>J'ai perdu ma passkey</summary>
            <input placeholder="Code de secours" />
          </details>
          <p class="soft small">Prototype : la passkey n'est pas demandée.</p>
        </main>
      </ProtoDocument>
    );
  },
};

function totalsByProvider<
  T extends { provider: "openai" | "gemini" | "mistral" },
>(models: readonly T[]): ["openai" | "gemini" | "mistral", T[]][] {
  const groups = new Map<"openai" | "gemini" | "mistral", T[]>();
  for (const model of models)
    groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
  return [...groups];
}

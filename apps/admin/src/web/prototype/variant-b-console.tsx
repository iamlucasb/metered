/** @jsxImportSource hono/jsx */
import type { Provider } from "@metered/protocol";
import type { Child } from "hono/jsx";
import { formatCount, formatPrice, formatUsd } from "../format";
import { PROVIDER_LABELS, totalOf, totalsBy } from "../usage-totals";
import {
  alertsOf,
  allClientSummaries,
  type ClientSummary,
  CURRENT_MONTH,
  operatorHistory,
  operatorMonth,
  PROTO_CLIENTS,
  PROTOTYPE_MONTHS,
} from "./prototype-data";
import {
  ACTOR_LABELS,
  AUDIT_LABELS,
  credits,
  dayShort,
  euros,
  type Frame,
  href,
  INVOICE_STATUS_LABELS,
  LEDGER_KIND_LABELS,
  linePoints,
  monthLabel,
  monthShort,
  ProtoDocument,
  percent,
  signedCredits,
  type Variant,
} from "./prototype-frame";

// PROTOTYPE, throwaway. Variant B « Console »: an operations console. Dark,
// a left sidebar with the clients and their balances, a command palette
// (⌘K), keyboard shortcuts (g then a letter), dense tables, monospace
// numbers, status chips, month tabs.

/** B is dark; E is the same console in a light theme. */
const STYLESHEETS: Partial<Record<Frame["variant"], string>> = {
  B: "variant-b.css",
  E: "variant-e.css",
};

const NAV = [
  {
    group: "Pilotage",
    items: [
      { key: "overview", path: "/", label: "Vue d'ensemble", go: "o" },
      { key: "usage", path: "/usage", label: "Consommation", go: "u" },
    ],
  },
  {
    group: "Facturation",
    items: [{ key: "clients", path: "/clients", label: "Clients", go: "c" }],
  },
  {
    group: "Passerelle",
    items: [
      { key: "keys", path: "/keys", label: "Clés d'app", go: "k" },
      { key: "prices", path: "/prices", label: "Grille de prix", go: "p" },
    ],
  },
  {
    group: "Admin",
    items: [
      { key: "audit", path: "/audit", label: "Journal", go: "j" },
      { key: "security", path: "/security", label: "Sécurité", go: "s" },
    ],
  },
] as const;

type ScreenKey = (typeof NAV)[number]["items"][number]["key"];

const HEALTH = {
  ok: { label: "OK", tone: "ok" },
  watch: { label: "SURV", tone: "warn" },
  alert: { label: "CRIT", tone: "error" },
} as const;

function Chip(props: {
  tone: "ok" | "warn" | "error" | "info" | "muted";
  children: Child;
}) {
  return <span class={`chip chip-${props.tone}`}>{props.children}</span>;
}

function Spark(props: {
  values: readonly number[];
  tone?: string;
  width?: number;
}) {
  const width = props.width ?? 72;
  return (
    <svg
      class={`spark spark-${props.tone ?? "accent"}`}
      width={width}
      height="20"
      viewBox={`-1 -2 ${width + 2} 24`}
      aria-hidden="true"
    >
      <polyline points={linePoints(props.values, width, 20)} />
    </svg>
  );
}

function Bar(props: { value: number; max: number; tone?: string }) {
  const width =
    props.max === 0 ? 0 : Math.max(1, (props.value / props.max) * 100);
  return (
    <svg
      class={`meter meter-${props.tone ?? "accent"}`}
      width="100"
      height="6"
      aria-hidden="true"
    >
      <rect class="meter-track" x="0" y="0" width="100" height="6" />
      <rect x="0" y="0" width={width.toFixed(1)} height="6" />
    </svg>
  );
}

export function Palette(props: { frame: Frame; open: boolean }) {
  const { frame } = props;
  const commands: { label: string; hint: string; path: string }[] = [
    ...NAV.flatMap((group) =>
      group.items.map((item) => ({
        label: `Aller à : ${item.label}`,
        hint: `g ${item.go}`,
        path: href(frame, item.path),
      })),
    ),
    ...PROTO_CLIENTS.map((client) => ({
      label: `Client : ${client.name}`,
      hint: client.slug,
      path: href(frame, `/clients/${client.slug}`),
    })),
    {
      label: "Relancer la facture F-2030-006 (Studio Lumen)",
      hint: "action",
      path: href(frame, "/clients/studio-lumen", { stub: "remind" }),
    },
    {
      label: "Vendre des crédits à…",
      hint: "action",
      path: href(frame, "/clients", { stub: "credit" }),
    },
    {
      label: "Créer une clé d'app",
      hint: "action",
      path: href(frame, "/keys", { created: "1" }),
    },
    {
      label: "Exporter la consommation de juin 2030",
      hint: "TSV",
      path: href(frame, "/usage", { stub: "export" }),
    },
    {
      label: "Chercher une référence de copie",
      hint: "ref:",
      path: href(frame, "/usage#copies"),
    },
  ];
  return (
    <div class="palette-backdrop" data-palette hidden={!props.open}>
      <div class="palette" role="dialog" aria-label="Commandes">
        <input
          placeholder="Aller à, client, facture, action…"
          autocomplete="off"
        />
        <ul>
          {commands.map((command) => (
            <li>
              <a href={command.path}>
                <span>{command.label}</span>
                <kbd>{command.hint}</kbd>
              </a>
            </li>
          ))}
        </ul>
        <p class="palette-foot">
          <kbd>↑</kbd> <kbd>↓</kbd> naviguer · <kbd>⏎</kbd> ouvrir ·{" "}
          <kbd>esc</kbd> fermer
        </p>
      </div>
    </div>
  );
}

function Shell(props: {
  frame: Frame;
  screen: ScreenKey;
  path: string[];
  tabs?: Child;
  actions?: Child;
  children?: Child;
}) {
  const { frame } = props;
  const clients = allClientSummaries(CURRENT_MONTH).map((summary) => ({
    slug: summary.client.slug,
    name: summary.client.name,
    balance: summary.balanceHundredths,
    health: summary.health,
  }));
  return (
    <ProtoDocument
      frame={frame}
      title={props.path.at(-1) ?? "metered"}
      stylesheet={STYLESHEETS[frame.variant] ?? "variant-b.css"}
    >
      <div class="console">
        <aside class="side">
          <a class="brand" href={href(frame, "/")}>
            <span class="brand-mark">▍</span>metered
            <span class="env">admin</span>
          </a>
          <button type="button" class="search" data-palette-open>
            <span>Rechercher…</span>
            <kbd>⌘K</kbd>
          </button>
          {NAV.map((group) => (
            <nav>
              <p class="side-group">{group.group}</p>
              {group.items.map((item) => (
                <>
                  <a
                    href={href(frame, item.path)}
                    data-go={item.go}
                    aria-current={
                      item.key === props.screen ? "page" : undefined
                    }
                  >
                    <span>{item.label}</span>
                    <kbd>g {item.go}</kbd>
                  </a>
                  {item.key === "clients" &&
                    clients.map((client) => (
                      <a
                        class="side-client"
                        href={href(frame, `/clients/${client.slug}`)}
                        aria-current={
                          props.path.includes(client.slug) ? "page" : undefined
                        }
                      >
                        <span class={`dot dot-${HEALTH[client.health].tone}`} />
                        <span>{client.name}</span>
                        <span class={`mono ${client.balance < 0 ? "neg" : ""}`}>
                          {credits(client.balance, 0)}
                        </span>
                      </a>
                    ))}
                </>
              ))}
            </nav>
          ))}
          <div class="side-foot">
            <p>
              <Chip tone="ok">passkey</Chip> vérifiée à 09:41
            </p>
            <a href={href(frame, "/sign-in")}>Se déconnecter</a>
          </div>
        </aside>
        <div class="main">
          <header class="bar">
            <p class="path mono">
              {props.path.map((part, i) => (
                <>
                  {i > 0 && <span class="sep">/</span>}
                  <span
                    class={i === props.path.length - 1 ? "here" : undefined}
                  >
                    {part}
                  </span>
                </>
              ))}
            </p>
            <div class="bar-right">
              {props.tabs}
              {props.actions}
            </div>
          </header>
          {frame.stubNotice !== null && (
            <p class="stub mono">
              <Chip tone="info">stub</Chip> {frame.stubNotice}
            </p>
          )}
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

function MonthTabs(props: {
  frame: Frame;
  path: string;
  month: string;
  extra?: Record<string, string>;
}) {
  return (
    <nav class="tabs mono" aria-label="Mois">
      {PROTOTYPE_MONTHS.map((month) => (
        <a
          href={href(props.frame, props.path, { ...props.extra, month })}
          aria-current={month === props.month ? "page" : undefined}
        >
          {monthShort(month)}
        </a>
      ))}
    </nav>
  );
}

function Panel(props: {
  title: string;
  meta?: Child;
  class?: string;
  children?: Child;
}) {
  return (
    <section class={`panel${props.class ? ` ${props.class}` : ""}`}>
      <header>
        <h2>{props.title}</h2>
        {props.meta !== undefined && <div class="panel-meta">{props.meta}</div>}
      </header>
      {props.children}
    </section>
  );
}

function Num(props: { children: Child; tone?: string | undefined }) {
  return (
    <td class={`num${props.tone ? ` ${props.tone}` : ""}`}>{props.children}</td>
  );
}

function ClientsGrid(props: {
  frame: Frame;
  clients: readonly ClientSummary[];
  month: string;
}) {
  return (
    <table class="grid">
      <thead>
        <tr>
          <th>état</th>
          <th>client</th>
          <th class="opt">apps</th>
          <th class="num">tarif</th>
          <th class="num opt">prix créd.</th>
          <th class="num">solde</th>
          <th class="num">couverture</th>
          <th>6 mois</th>
          <th class="num">créd. mois</th>
          <th class="num">montant</th>
          <th class="num opt">coût</th>
          <th class="num">marge</th>
          <th class="num">impayé</th>
        </tr>
      </thead>
      <tbody>
        {props.clients.map((summary) => (
          <tr>
            <td>
              <Chip tone={HEALTH[summary.health].tone}>
                {HEALTH[summary.health].label}
              </Chip>
            </td>
            <td>
              <a
                href={href(props.frame, `/clients/${summary.client.slug}`, {
                  month: props.month,
                })}
              >
                {summary.client.name}
              </a>
            </td>
            <td class="mono dim opt">{summary.client.apps.length}</td>
            <Num>×{summary.client.multiple}</Num>
            <Num tone="opt">{euros(summary.client.creditPriceCents)}</Num>
            <Num tone={summary.balanceHundredths < 0 ? "neg" : undefined}>
              {credits(summary.balanceHundredths)}
            </Num>
            <Num tone={summary.monthsLeft < 2 ? "warn" : "dim"}>
              {summary.balanceHundredths < 0
                ? "—"
                : `${summary.monthsLeft.toFixed(1).replace(".", ",")} m`}
            </Num>
            <td>
              <Spark values={summary.history.map((m) => m.creditsHundredths)} />
            </td>
            <Num>{credits(summary.month.creditsHundredths)}</Num>
            <Num>{euros(summary.month.revenueCents)}</Num>
            <Num tone="dim opt">{euros(summary.month.costCents)}</Num>
            <Num tone="pos">
              {euros(summary.month.marginCents)}{" "}
              <span class="dim">
                {percent(summary.month.marginCents, summary.month.revenueCents)}
              </span>
            </Num>
            <Num tone={summary.unpaidCents > 0 ? "warn" : "dim"}>
              {summary.unpaidCents > 0 ? euros(summary.unpaidCents) : "—"}
            </Num>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const LEVEL = {
  alert: { label: "CRIT", tone: "error" },
  watch: { label: "WARN", tone: "warn" },
  info: { label: "INFO", tone: "info" },
} as const;

export const variantB: Variant = {
  key: "B",
  name: "Console",

  overview(props) {
    const frame = props;
    const total = totalOf(props.usage.rows);
    const providers = totalsBy(props.usage.rows, (row) => row.provider);
    const operator = operatorMonth(props.month);
    const history = operatorHistory();
    const usageHistory = [...props.months].reverse();
    const alerts = alertsOf(props.clients);
    const maxProvider = Math.max(
      ...providers.map((p) => p.totals.costMicroUsd),
    );
    const kpis = [
      {
        label: "crédits consommés",
        value: euros(operator.revenueCents),
        spark: history.map((m) => m.revenueCents),
        tone: "accent",
      },
      {
        label: "coût fournisseurs",
        value: euros(operator.costCents),
        spark: history.map((m) => m.costCents),
        tone: "muted",
      },
      {
        label: "marge",
        value: euros(operator.marginCents),
        sub: percent(operator.marginCents, operator.revenueCents),
        spark: history.map((m) => m.marginCents),
        tone: "ok",
      },
      {
        label: "appels",
        value: formatCount(total.calls),
        spark: usageHistory.map((m) => m.calls),
        tone: "accent",
      },
      {
        label: "taux d'échec",
        value: percent(total.failedCalls, total.calls, 2),
        sub: `${formatCount(total.failedCalls)} appels`,
        spark: usageHistory.map((m) => m.failedCalls / Math.max(m.calls, 1)),
        tone: "warn",
      },
      {
        label: "sans prix",
        value: formatCount(total.callsWithoutPrice),
        sub: "à ajouter à la grille",
        spark: usageHistory.map((m) => m.callsWithoutPrice),
        tone: "error",
      },
    ];
    return (
      <Shell
        frame={frame}
        screen="overview"
        path={["metered", "vue-d-ensemble"]}
        tabs={<MonthTabs frame={frame} path="/" month={props.month} />}
      >
        <div class="kpis">
          {kpis.map((kpi) => (
            <div class="kpi">
              <p class="kpi-label">{kpi.label}</p>
              <p class="kpi-value mono">{kpi.value}</p>
              <p class="kpi-sub mono">{kpi.sub ?? "\u00a0"}</p>
              <Spark values={kpi.spark} tone={kpi.tone} width={120} />
            </div>
          ))}
        </div>
        <div class="cols">
          <Panel
            title="À traiter"
            meta={
              <span class="mono dim">
                {alerts.filter((a) => a.level === "alert").length} crit ·{" "}
                {alerts.filter((a) => a.level === "watch").length} warn
              </span>
            }
          >
            <ul class="alerts">
              {alerts.map((alert) => (
                <li>
                  <Chip tone={LEVEL[alert.level].tone}>
                    {LEVEL[alert.level].label}
                  </Chip>
                  <a href={href(frame, alert.path)}>{alert.title}</a>
                  <span class="dim">{alert.detail}</span>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel
            title="Fournisseurs"
            meta={<span class="mono dim">USD · {monthLabel(props.month)}</span>}
          >
            <table class="grid">
              <thead>
                <tr>
                  <th>fournisseur</th>
                  <th class="num">appels</th>
                  <th class="num">échecs</th>
                  <th class="num">sans prix</th>
                  <th class="num">coût</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {providers.map(({ key, totals }) => (
                  <tr>
                    <td>{PROVIDER_LABELS[key]}</td>
                    <Num>{formatCount(totals.calls)}</Num>
                    <Num tone={totals.failedCalls > 0 ? "warn" : "dim"}>
                      {formatCount(totals.failedCalls)}
                    </Num>
                    <Num tone={totals.callsWithoutPrice > 0 ? "neg" : "dim"}>
                      {formatCount(totals.callsWithoutPrice)}
                    </Num>
                    <Num>{formatUsd(totals.costMicroUsd)}</Num>
                    <td>
                      <Bar value={totals.costMicroUsd} max={maxProvider} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </div>
        <Panel
          title="Clients"
          meta={
            <a class="mono" href={href(frame, "/clients")}>
              tout voir →
            </a>
          }
        >
          <ClientsGrid
            frame={frame}
            clients={props.clients}
            month={props.month}
          />
        </Panel>
      </Shell>
    );
  },

  clients(props) {
    const frame = props;
    const counts = {
      all: props.clients.length,
      alert: props.clients.filter((c) => c.health === "alert").length,
      watch: props.clients.filter((c) => c.health === "watch").length,
    };
    const totalRevenue = props.clients.reduce(
      (s, c) => s + c.month.revenueCents,
      0,
    );
    const totalMargin = props.clients.reduce(
      (s, c) => s + c.month.marginCents,
      0,
    );
    const unpaid = props.clients.reduce((s, c) => s + c.unpaidCents, 0);
    return (
      <Shell
        frame={frame}
        screen="clients"
        path={["metered", "clients"]}
        tabs={<MonthTabs frame={frame} path="/clients" month={props.month} />}
        actions={
          <a
            class="btn primary"
            href={href(frame, "/clients", { stub: "new-client" })}
          >
            + client <kbd>n</kbd>
          </a>
        }
      >
        <div class="filters mono">
          <a aria-current="page" href={href(frame, "/clients")}>
            tous <b>{counts.all}</b>
          </a>
          <a href={href(frame, "/clients")}>
            crit <b>{counts.alert}</b>
          </a>
          <a href={href(frame, "/clients")}>
            surv <b>{counts.watch}</b>
          </a>
          <span class="filters-sum">
            montant {euros(totalRevenue)} · marge {euros(totalMargin)} · impayé{" "}
            <span class="warn">{euros(unpaid)}</span>
          </span>
        </div>
        <Panel title={`Clients · ${monthLabel(props.month)}`}>
          <ClientsGrid
            frame={frame}
            clients={props.clients}
            month={props.month}
          />
        </Panel>
      </Shell>
    );
  },

  client(props) {
    const frame = props;
    const { summary } = props;
    const { client } = summary;
    const base = `/clients/${client.slug}`;
    const statementCredits = props.statement.reduce(
      (s, l) => s + l.creditsHundredths,
      0,
    );
    return (
      <Shell
        frame={frame}
        screen="clients"
        path={["metered", "clients", client.slug]}
        actions={
          <>
            <a class="btn" href={href(frame, base, { stub: "adjust" })}>
              ajuster <kbd>a</kbd>
            </a>
            <a class="btn primary" href={href(frame, base, { stub: "credit" })}>
              vendre des crédits <kbd>v</kbd>
            </a>
          </>
        }
      >
        <div class="split">
          <aside class="props">
            <h1>{client.name}</h1>
            <Chip tone={HEALTH[summary.health].tone}>
              {summary.health === "alert"
                ? "à traiter"
                : summary.health === "watch"
                  ? "à surveiller"
                  : "à jour"}
            </Chip>
            <p class="balance mono">
              <span class={summary.balanceHundredths < 0 ? "neg" : undefined}>
                {credits(summary.balanceHundredths)}
              </span>
              <small>crédits</small>
            </p>
            <dl>
              <dt>slug</dt>
              <dd class="mono">{client.slug}</dd>
              <dt>contact</dt>
              <dd class="mono">{client.contact}</dd>
              <dt>depuis</dt>
              <dd class="mono">{client.since}</dd>
              <dt>tarif</dt>
              <dd class="mono">×{client.multiple} le coût facturé</dd>
              <dt>prix du crédit</dt>
              <dd class="mono">{euros(client.creditPriceCents)}</dd>
              <dt>coût par crédit</dt>
              <dd class="mono">
                {euros(Math.round(client.creditPriceCents / client.multiple))}
              </dd>
              <dt>impayé</dt>
              <dd class={`mono${summary.unpaidCents > 0 ? " warn" : ""}`}>
                {euros(summary.unpaidCents)}
              </dd>
            </dl>
            <p class="side-group">apps</p>
            <ul class="apps mono">
              {client.apps.map((app) => {
                const key = props.keys.find(
                  (k) => k.app === app.app && k.revokedAt === null,
                );
                return (
                  <li>
                    <span>{app.app}</span>
                    <span class="dim">
                      {key ? `clé ${key.id}` : "sans clé"}
                      {app.billed ? "" : " · non facturée"}
                    </span>
                  </li>
                );
              })}
            </ul>
            <p class="side-group">crédits par mois</p>
            <table class="mini mono">
              <tbody>
                {summary.history.map((m) => (
                  <tr>
                    <td>{monthShort(m.month)}</td>
                    <td class="num">{credits(m.creditsHundredths, 0)}</td>
                    <td>
                      <Bar
                        value={m.creditsHundredths}
                        max={Math.max(
                          ...summary.history.map((h) => h.creditsHundredths),
                        )}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </aside>
          <div class="detail">
            <Panel
              title="Factures"
              meta={<span class="mono dim">{summary.invoices.length}</span>}
            >
              <table class="grid">
                <thead>
                  <tr>
                    <th>n°</th>
                    <th>émise</th>
                    <th>échéance</th>
                    <th class="num">crédits</th>
                    <th class="num">montant</th>
                    <th>état</th>
                    <th>relances</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {summary.invoices.map((invoice) => (
                    <tr>
                      <td class="mono">
                        <a href={href(frame, base, { stub: "invoice" })}>
                          {invoice.number}
                        </a>
                      </td>
                      <td class="mono dim">{dayShort(invoice.issuedOn)}</td>
                      <td class="mono dim">{dayShort(invoice.dueOn)}</td>
                      <Num>{credits(invoice.creditsHundredths, 0)}</Num>
                      <Num>{euros(invoice.amountCents)}</Num>
                      <td>
                        <Chip
                          tone={
                            invoice.status === "paid"
                              ? "ok"
                              : invoice.status === "overdue"
                                ? "error"
                                : "warn"
                          }
                        >
                          {INVOICE_STATUS_LABELS[invoice.status]}
                        </Chip>
                      </td>
                      <td class="mono dim">
                        {invoice.reminders.length === 0
                          ? "—"
                          : `${invoice.reminders.length} · ${dayShort(invoice.reminders.at(-1) ?? "")}`}
                      </td>
                      <td class="row-actions">
                        {invoice.status !== "paid" && (
                          <>
                            <a
                              class="btn tiny"
                              href={href(frame, base, { stub: "remind" })}
                            >
                              relancer
                            </a>
                            <a
                              class="btn tiny"
                              href={href(frame, base, { stub: "paid" })}
                            >
                              payée
                            </a>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
            <Panel
              title="Mouvements"
              meta={<span class="mono dim">registre de crédits</span>}
            >
              <table class="grid">
                <thead>
                  <tr>
                    <th>date</th>
                    <th>nature</th>
                    <th class="num">crédits</th>
                    <th class="num">solde</th>
                  </tr>
                </thead>
                <tbody>
                  {props.ledger.map((move) => (
                    <tr title={move.label}>
                      <td class="mono dim">{dayShort(move.on)}</td>
                      <td>
                        {LEDGER_KIND_LABELS[move.kind]}
                        <span class="dim small">
                          {" "}
                          {move.label.replace(/^[^,:]*[,:]?\s*/, "")}
                        </span>
                      </td>
                      <Num
                        tone={move.creditsHundredths < 0 ? undefined : "pos"}
                      >
                        {signedCredits(move.creditsHundredths)}
                      </Num>
                      <Num tone={move.balanceHundredths < 0 ? "neg" : "dim"}>
                        {credits(move.balanceHundredths)}
                      </Num>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
            <Panel
              title={`Relevé ${props.month}`}
              meta={
                <>
                  <MonthTabs frame={frame} path={base} month={props.month} />
                  <a
                    class="btn tiny"
                    href={href(frame, base, {
                      month: props.month,
                      stub: "statement",
                    })}
                  >
                    exporter
                  </a>
                </>
              }
            >
              <table class="grid">
                <thead>
                  <tr>
                    <th>copy_ref</th>
                    <th>app</th>
                    <th class="num">tent.</th>
                    <th class="num">coût USD</th>
                    <th class="num">crédits</th>
                    <th class="num">montant</th>
                    <th>dernier appel</th>
                  </tr>
                </thead>
                <tbody>
                  {props.statement.slice(0, 16).map((line) => (
                    <tr>
                      <td class="mono">{line.copy.copyRef}</td>
                      <td class="mono dim">{line.copy.app}</td>
                      <Num tone={line.copy.attempts > 1 ? "warn" : "dim"}>
                        {line.copy.attempts}
                      </Num>
                      <Num tone="dim">{formatUsd(line.copy.costMicroUsd)}</Num>
                      <Num>{credits(line.creditsHundredths)}</Num>
                      <Num>{euros(line.amountCents)}</Num>
                      <td class="mono dim">
                        {line.copy.lastCallAt.slice(5, 16).replace("T", " ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colspan={4} class="mono dim">
                      {formatCount(props.statement.length)} copies · 16
                      affichées · j/k pour défiler
                    </td>
                    <Num>{credits(statementCredits)}</Num>
                    <Num>{euros(summary.month.revenueCents)}</Num>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </Panel>
          </div>
        </div>
      </Shell>
    );
  },

  usage(props) {
    const frame = props;
    const providers = ["openai", "gemini", "mistral"] as const;
    const apps = totalsBy(props.usage.rows, (row) => row.app);
    const cell = (app: string, provider: Provider) =>
      totalOf(
        props.usage.rows.filter(
          (r) => r.app === app && r.provider === provider,
        ),
      );
    const models = totalsBy(
      props.usage.rows,
      (row) => `${row.provider}\u0000${row.model ?? ""}`,
    );
    const total = totalOf(props.usage.rows);
    const clientOf = (app: string) =>
      props.clients.find((c) => c.apps.some((a) => a.app === app));
    return (
      <Shell
        frame={frame}
        screen="usage"
        path={["metered", "consommation", props.month]}
        tabs={<MonthTabs frame={frame} path="/usage" month={props.month} />}
        actions={
          <a
            class="btn"
            href={href(frame, "/usage", { month: props.month, stub: "export" })}
          >
            export tsv <kbd>e</kbd>
          </a>
        }
      >
        <p class="no-content dim">
          Aucun contenu n'est conservé : seules les métadonnées des appels le
          sont.
        </p>
        <Panel
          title="App × fournisseur"
          meta={<span class="mono dim">coût USD · appels · échecs</span>}
        >
          <table class="grid pivot">
            <thead>
              <tr>
                <th>app</th>
                <th>client</th>
                {providers.map((p) => (
                  <th class="num">{PROVIDER_LABELS[p]}</th>
                ))}
                <th class="num">appels</th>
                <th class="num">échecs</th>
                <th class="num">sans prix</th>
                <th class="num">total USD</th>
              </tr>
            </thead>
            <tbody>
              {apps.map(({ key, totals }) => {
                const client = clientOf(key);
                return (
                  <tr>
                    <td class="mono">{key}</td>
                    <td>
                      {client ? (
                        <a href={href(frame, `/clients/${client.slug}`)}>
                          {client.name}
                        </a>
                      ) : (
                        <Chip tone="warn">sans client</Chip>
                      )}
                    </td>
                    {providers.map((p) => {
                      const c = cell(key, p);
                      return (
                        <Num tone={c.calls === 0 ? "dim" : undefined}>
                          {c.calls === 0 ? "—" : formatUsd(c.costMicroUsd)}
                        </Num>
                      );
                    })}
                    <Num>{formatCount(totals.calls)}</Num>
                    <Num tone={totals.failedCalls > 0 ? "warn" : "dim"}>
                      {formatCount(totals.failedCalls)}
                    </Num>
                    <Num tone={totals.callsWithoutPrice > 0 ? "neg" : "dim"}>
                      {formatCount(totals.callsWithoutPrice)}
                    </Num>
                    <Num>{formatUsd(totals.costMicroUsd)}</Num>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colspan={2}>total</td>
                {providers.map((p) => (
                  <Num>
                    {formatUsd(
                      totalOf(props.usage.rows.filter((r) => r.provider === p))
                        .costMicroUsd,
                    )}
                  </Num>
                ))}
                <Num>{formatCount(total.calls)}</Num>
                <Num>{formatCount(total.failedCalls)}</Num>
                <Num>{formatCount(total.callsWithoutPrice)}</Num>
                <Num>{formatUsd(total.costMicroUsd)}</Num>
              </tr>
            </tfoot>
          </table>
        </Panel>
        <div class="cols uneven">
          <Panel title="Modèles">
            <table class="grid">
              <thead>
                <tr>
                  <th>modèle</th>
                  <th class="num">appels</th>
                  <th class="num">tok. entrée</th>
                  <th class="num">tok. sortie</th>
                  <th class="num">pages</th>
                  <th class="num">USD</th>
                </tr>
              </thead>
              <tbody>
                {models.map(({ key, totals }) => {
                  const [, model] = key.split("\u0000");
                  return (
                    <tr>
                      <td class="mono">
                        {model}
                        {totals.callsWithoutPrice > 0 && (
                          <Chip tone="error">sans prix</Chip>
                        )}
                      </td>
                      <Num>{formatCount(totals.calls)}</Num>
                      <Num tone="dim">{formatCount(totals.inputTokens)}</Num>
                      <Num tone="dim">{formatCount(totals.outputTokens)}</Num>
                      <Num tone="dim">{formatCount(totals.units)}</Num>
                      <Num>{formatUsd(totals.costMicroUsd)}</Num>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Panel>
          <Panel title="Mois">
            <table class="grid">
              <thead>
                <tr>
                  <th>mois</th>
                  <th class="num">appels</th>
                  <th class="num">échecs</th>
                  <th class="num">USD</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {props.months.map((m) => (
                  <tr
                    aria-current={m.month === props.month ? "true" : undefined}
                  >
                    <td class="mono">
                      <a href={href(frame, "/usage", { month: m.month })}>
                        {m.month}
                      </a>
                    </td>
                    <Num>{formatCount(m.calls)}</Num>
                    <Num tone="dim">{formatCount(m.failedCalls)}</Num>
                    <Num>{formatUsd(m.costMicroUsd)}</Num>
                    <td>
                      <Bar
                        value={m.costMicroUsd}
                        max={Math.max(
                          ...props.months.map((x) => x.costMicroUsd),
                        )}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </div>
        <Panel
          title="Copies"
          meta={
            <form method="get" action="/usage" class="ref-search mono">
              <input type="hidden" name="variant" value={frame.variant} />
              <input type="hidden" name="month" value={props.month} />
              <label>
                ref:
                <input
                  name="ref"
                  value={props.ref ?? ""}
                  placeholder="c8f2b6…"
                  spellcheck={false}
                  autocomplete="off"
                />
              </label>
            </form>
          }
        >
          <table class="grid">
            <thead>
              <tr>
                <th>copy_ref</th>
                <th>app</th>
                <th class="num">tent.</th>
                <th class="num">appels</th>
                <th class="num">échecs</th>
                <th class="num">USD</th>
                <th>premier</th>
                <th>dernier</th>
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.slice(0, 14).map((copy) => (
                <tr>
                  <td class="mono">{copy.copyRef}</td>
                  <td class="mono dim">{copy.app}</td>
                  <Num tone={copy.attempts > 1 ? "warn" : "dim"}>
                    {copy.attempts}
                  </Num>
                  <Num>{copy.calls}</Num>
                  <Num tone={copy.failedCalls > 0 ? "warn" : "dim"}>
                    {copy.failedCalls}
                  </Num>
                  <Num>{formatUsd(copy.costMicroUsd)}</Num>
                  <td class="mono dim">
                    {copy.firstCallAt.slice(5, 16).replace("T", " ")}
                  </td>
                  <td class="mono dim">
                    {copy.lastCallAt.slice(5, 16).replace("T", " ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      </Shell>
    );
  },

  keys(props) {
    const frame = props;
    const clientOf = (app: string) =>
      props.clients.find((c) => c.apps.some((a) => a.app === app));
    const active = props.keys.filter((k) => k.revokedAt === null).length;
    return (
      <Shell
        frame={frame}
        screen="keys"
        path={["metered", "passerelle", "clés"]}
        actions={
          <a class="btn primary" href={href(frame, "/keys", { created: "1" })}>
            + clé <kbd>n</kbd>
          </a>
        }
      >
        {props.created !== null && (
          <section class="once">
            <p class="once-head mono">
              <Chip tone="warn">affichée une seule fois</Chip> clé n°{" "}
              {props.created.id} créée pour {props.created.app}
            </p>
            <pre class="once-key mono">{props.created.key}</pre>
            <p class="once-foot">
              <span class="btn primary">
                copier <kbd>c</kbd>
              </span>
              <span class="dim">
                La passerelle n'en garde qu'une empreinte : fermée, cette clé ne
                se relit plus.
              </span>
              <a class="btn" href={href(frame, "/keys")}>
                j'ai copié <kbd>esc</kbd>
              </a>
            </p>
          </section>
        )}
        {props.revoking !== null && (
          <section class="once danger">
            <p class="once-head mono">
              <Chip tone="error">révoquer</Chip> clé n° {props.revoking.id} ·{" "}
              {props.revoking.app}
            </p>
            <p>
              Les appels qui présentent cette clé seront refusés aussitôt.
              Passkey vérifiée il y a moins de 15 min.
            </p>
            <p class="once-foot">
              <a class="btn danger" href={href(frame, "/keys")}>
                révoquer <kbd>⏎</kbd>
              </a>
              <a class="btn" href={href(frame, "/keys")}>
                annuler <kbd>esc</kbd>
              </a>
            </p>
          </section>
        )}
        <Panel
          title="Clés d'app"
          meta={
            <span class="mono dim">
              {active} actives · {props.keys.length - active} révoquée
            </span>
          }
        >
          <table class="grid">
            <thead>
              <tr>
                <th class="num">id</th>
                <th>app</th>
                <th>env</th>
                <th>client</th>
                <th>créée</th>
                <th>état</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.keys.map((key) => (
                <tr class={key.revokedAt === null ? undefined : "off"}>
                  <Num>{key.id}</Num>
                  <td class="mono">{key.app}</td>
                  <td>
                    <Chip tone={key.app.endsWith("-prod") ? "info" : "muted"}>
                      {key.app.endsWith("-prod")
                        ? "prod"
                        : key.app.endsWith("-preprod")
                          ? "preprod"
                          : "interne"}
                    </Chip>
                  </td>
                  <td>
                    {clientOf(key.app)?.name ?? <span class="dim">—</span>}
                  </td>
                  <td class="mono dim">
                    {key.createdAt.slice(0, 16).replace("T", " ")}
                  </td>
                  <td>
                    {key.revokedAt === null ? (
                      <Chip tone="ok">active</Chip>
                    ) : (
                      <span class="mono dim">
                        révoquée {key.revokedAt.slice(0, 10)}
                      </span>
                    )}
                  </td>
                  <td class="row-actions">
                    {key.revokedAt === null && (
                      <a
                        class="btn tiny danger"
                        href={href(frame, "/keys", { revoke: String(key.id) })}
                      >
                        révoquer
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <p class="dim small">
          Rotation : créer la nouvelle clé, passer l'app dessus, révoquer
          l'ancienne. Créer et révoquer demandent une passkey vérifiée il y a
          moins de 15 minutes.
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
        path={["metered", "passerelle", "grille", props.priceList.version]}
      >
        <Panel
          title="Grille de prix"
          meta={
            <span class="mono dim">
              {props.priceList.version} · {props.priceList.currency} · lecture
              seule · PRICE_LIST_PATH
            </span>
          }
        >
          <table class="grid">
            <thead>
              <tr>
                <th>fournisseur</th>
                <th>modèle</th>
                <th class="num">entrée /M</th>
                <th class="num">cache /M</th>
                <th class="num">sortie /M</th>
                <th class="num">page</th>
                <th>source</th>
                <th>relevé</th>
                <th>état</th>
              </tr>
            </thead>
            <tbody>
              {props.priceList.models.map((price) => (
                <tr>
                  <td>{PROVIDER_LABELS[price.provider]}</td>
                  <td class="mono">{price.model}</td>
                  <Num>
                    {price.perMillionTokens
                      ? formatPrice(price.perMillionTokens.input)
                      : "—"}
                  </Num>
                  <Num tone="dim">
                    {price.perMillionTokens?.cachedInput !== undefined
                      ? formatPrice(price.perMillionTokens.cachedInput)
                      : "="}
                  </Num>
                  <Num>
                    {price.perMillionTokens
                      ? formatPrice(price.perMillionTokens.output)
                      : "—"}
                  </Num>
                  <Num>
                    {price.perUnit ? formatPrice(price.perUnit.price) : "—"}
                  </Num>
                  <td class="mono dim">{new URL(price.source).hostname}</td>
                  <td class="mono dim">{price.checkedOn}</td>
                  <td>
                    <Chip tone={price.toConfirm ? "warn" : "ok"}>
                      {price.toConfirm ? "à confirmer" : "confirmé"}
                    </Chip>
                  </td>
                </tr>
              ))}
              <tr class="missing">
                <td>Gemini (Vertex AI)</td>
                <td class="mono">example-gemini-preview-model</td>
                <td colspan={6} class="mono">
                  absent de la grille · 15 appels sans prix depuis mai
                </td>
                <td>
                  <Chip tone="error">manquant</Chip>
                </td>
              </tr>
            </tbody>
          </table>
        </Panel>
      </Shell>
    );
  },

  audit(props) {
    const frame = props;
    return (
      <Shell
        frame={frame}
        screen="audit"
        path={["metered", "admin", "journal"]}
      >
        <p class="chain mono">
          {props.chain.ok ? (
            <Chip tone="ok">chaîne intacte</Chip>
          ) : (
            <Chip tone="error">chaîne rompue</Chip>
          )}{" "}
          {props.chain.entries} entrées · tête #{props.head?.seq} · sha256{" "}
          {props.head?.hash}
        </p>
        <Panel
          title="Journal"
          meta={
            <span class="mono dim">append-only · le plus récent d'abord</span>
          }
        >
          <ol class="log mono">
            {props.entries.map((entry) => (
              <li>
                <span class="dim">#{String(entry.seq).padStart(3, "0")}</span>
                <span class="dim">
                  {entry.at.slice(0, 16).replace("T", " ")}
                </span>
                <span class={`actor actor-${entry.actor}`}>
                  {ACTOR_LABELS[entry.actor] ?? entry.actor}
                </span>
                <span class="action">
                  {AUDIT_LABELS[entry.action] ?? entry.action}
                </span>
                <span class="dim">
                  {Object.entries(entry.details)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(" ")}
                </span>
                <span class="hash">{entry.hash.slice(0, 10)}</span>
              </li>
            ))}
          </ol>
        </Panel>
      </Shell>
    );
  },

  security(props) {
    const frame = props;
    return (
      <Shell
        frame={frame}
        screen="security"
        path={["metered", "admin", "sécurité"]}
      >
        <div class="cols">
          <Panel
            title="Passkeys"
            meta={
              <a
                class="btn tiny primary"
                href={href(frame, "/security", { stub: "add-passkey" })}
              >
                + passkey
              </a>
            }
          >
            <table class="grid">
              <thead>
                <tr>
                  <th>nom</th>
                  <th>ajoutée</th>
                  <th>dernier usage</th>
                  <th>synchro</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {props.passkeys.map((passkey) => (
                  <tr>
                    <td>{passkey.name}</td>
                    <td class="mono dim">{passkey.createdAt.slice(0, 10)}</td>
                    <td class="mono">
                      {passkey.lastUsedAt?.slice(0, 16).replace("T", " ") ??
                        "jamais"}
                    </td>
                    <td>
                      <Chip tone={passkey.backedUp ? "ok" : "warn"}>
                        {passkey.backedUp ? "oui" : "non"}
                      </Chip>
                    </td>
                    <td class="row-actions">
                      <a
                        class="btn tiny danger"
                        href={href(frame, "/security")}
                      >
                        retirer
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
          <Panel title="Session">
            <dl class="kv mono">
              <dt>vérification</dt>
              <dd>
                <Chip tone="ok">récente</Chip> 09:41 UTC, valable 15 min
              </dd>
              <dt>session</dt>
              <dd>ouverte à 09:40 UTC, ferme à 21:40 UTC</dd>
              <dt>codes de secours</dt>
              <dd>
                {props.recoveryCodesLeft}/10 inutilisés{" "}
                <a
                  class="btn tiny"
                  href={href(frame, "/security", { stub: "codes" })}
                >
                  renouveler
                </a>
              </dd>
            </dl>
          </Panel>
        </div>
      </Shell>
    );
  },

  signIn(props) {
    const frame = props;
    return (
      <ProtoDocument
        frame={frame}
        title="Connexion"
        stylesheet={STYLESHEETS[frame.variant] ?? "variant-b.css"}
        bodyClass="signin"
      >
        <main class="signin-box">
          <p class="brand">
            <span class="brand-mark">▍</span>metered{" "}
            <span class="env">admin</span>
          </p>
          <p class="mono dim">$ connexion --passkey</p>
          <a class="btn primary wide" href={href(frame, "/")}>
            Se connecter avec une passkey <kbd>⏎</kbd>
          </a>
          <details open={props.recoveryOpen}>
            <summary class="mono dim">code de secours</summary>
            <input class="mono" placeholder="XXXX-XXXX-XXXX-XXXX" />
          </details>
          <p class="mono dim small">
            Prototype : la passkey n'est pas demandée.
          </p>
        </main>
      </ProtoDocument>
    );
  },
};

/** E « Console claire »: B's structure, shortcuts and density, light theme. */
export const variantE: Variant = {
  ...variantB,
  key: "E",
  name: "Console claire",
};

/** @jsxImportSource hono/jsx */
import type { Provider } from "@metered/protocol";
import type { Child } from "hono/jsx";
import { formatCount, formatDateTime, formatPrice, formatUsd } from "../format";
import { PROVIDER_LABELS, totalOf, totalsBy } from "../usage-totals";
import { alertsOf, type ClientSummary, operatorMonth } from "./prototype-data";
import {
  ACTOR_LABELS,
  AUDIT_LABELS,
  credits,
  dayLabel,
  euros,
  type Frame,
  href,
  INVOICE_STATUS_LABELS,
  LEDGER_KIND_LABELS,
  monthLabel,
  monthNeighbours,
  ProtoDocument,
  percent,
  signedCredits,
  type Variant,
} from "./prototype-frame";

// PROTOTYPE, throwaway. Variant A « Sobre »: today's admin tidied up. Top
// menu, one column, page header with its actions on the right, a month
// pager instead of a select, white table cards, plain badges.

const SCREENS = [
  { key: "overview", path: "/", label: "Vue d'ensemble" },
  { key: "clients", path: "/clients", label: "Clients" },
  { key: "usage", path: "/usage", label: "Consommation" },
  { key: "keys", path: "/keys", label: "Clés d'app" },
  { key: "prices", path: "/prices", label: "Grille de prix" },
  { key: "audit", path: "/audit", label: "Journal" },
  { key: "security", path: "/security", label: "Sécurité" },
] as const;

type ScreenKey = (typeof SCREENS)[number]["key"];

function Shell(props: {
  frame: Frame;
  screen: ScreenKey;
  title: string;
  crumbs?: { label: string; path: string }[];
  actions?: Child;
  children?: Child;
}) {
  const { frame } = props;
  return (
    <ProtoDocument frame={frame} title={props.title} stylesheet="variant-a.css">
      <header class="top">
        <a class="brand" href={href(frame, "/")}>
          metered <span>admin</span>
        </a>
        <nav>
          {SCREENS.map((screen) => (
            <a
              href={href(frame, screen.path)}
              aria-current={screen.key === props.screen ? "page" : undefined}
            >
              {screen.label}
            </a>
          ))}
        </nav>
        <a class="sign-out" href={href(frame, "/sign-in")}>
          Se déconnecter
        </a>
      </header>
      <main>
        {props.crumbs !== undefined && (
          <p class="crumbs">
            {props.crumbs.map((crumb) => (
              <>
                <a href={href(frame, crumb.path)}>{crumb.label}</a>
                <span aria-hidden="true">/</span>
              </>
            ))}
          </p>
        )}
        <div class="page-head">
          <h1>{props.title}</h1>
          {props.actions !== undefined && (
            <div class="page-actions">{props.actions}</div>
          )}
        </div>
        {frame.stubNotice !== null && (
          <p class="notice notice-info" role="status">
            {frame.stubNotice}
          </p>
        )}
        {props.children}
      </main>
    </ProtoDocument>
  );
}

function MonthPager(props: {
  frame: Frame;
  path: string;
  month: string;
  months: readonly string[];
  extra?: Record<string, string>;
}) {
  const { previous, next } = monthNeighbours(props.month, props.months);
  const link = (month: string | null, label: string, text: string) =>
    month === null ? (
      <span class="pager-step" aria-disabled="true">
        {text}
      </span>
    ) : (
      <a
        class="pager-step"
        href={href(props.frame, props.path, { ...props.extra, month })}
        title={label}
      >
        {text}
      </a>
    );
  return (
    <div class="pager">
      {link(previous, "Mois précédent", "‹")}
      <span class="pager-month">{monthLabel(props.month)}</span>
      {link(next, "Mois suivant", "›")}
    </div>
  );
}

function Stat(props: {
  label: string;
  value: string;
  hint?: string;
  tone?: "warn" | "good" | undefined;
}) {
  return (
    <div class={`stat${props.tone ? ` stat-${props.tone}` : ""}`}>
      <span class="stat-label">{props.label}</span>
      <span class="stat-value">{props.value}</span>
      {props.hint !== undefined && <span class="stat-hint">{props.hint}</span>}
    </div>
  );
}

const HEALTH = {
  ok: { label: "à jour", tone: "ok" },
  watch: { label: "à surveiller", tone: "warn" },
  alert: { label: "à traiter", tone: "error" },
} as const;

function Badge(props: {
  tone: "ok" | "warn" | "error" | "muted";
  children: Child;
}) {
  return <span class={`badge badge-${props.tone}`}>{props.children}</span>;
}

function Flagged(props: { value: number }) {
  return (
    <span class={props.value > 0 ? "flag" : undefined}>
      {formatCount(props.value)}
    </span>
  );
}

function ClientsTable(props: {
  frame: Frame;
  clients: readonly ClientSummary[];
  month: string;
}) {
  return (
    <div class="table-card">
      <table>
        <thead>
          <tr>
            <th>Client</th>
            <th>Tarif</th>
            <th class="num">Solde (crédits)</th>
            <th class="num">Copies</th>
            <th class="num">Crédits consommés</th>
            <th class="num">Montant</th>
            <th class="num">Coût</th>
            <th class="num">Marge</th>
            <th>État</th>
          </tr>
        </thead>
        <tbody>
          {props.clients.map((summary) => (
            <tr>
              <td>
                <a
                  href={href(props.frame, `/clients/${summary.client.slug}`, {
                    month: props.month,
                  })}
                >
                  <strong>{summary.client.name}</strong>
                </a>
                <div class="sub">
                  {summary.client.apps.map((app) => app.app).join(", ")}
                </div>
              </td>
              <td class="nowrap">
                ×{summary.client.multiple},{" "}
                {euros(summary.client.creditPriceCents)}
              </td>
              <td
                class={`num${summary.balanceHundredths < 0 ? " negative" : ""}`}
              >
                {credits(summary.balanceHundredths)}
              </td>
              <td class="num">{formatCount(summary.month.copies)}</td>
              <td class="num">{credits(summary.month.creditsHundredths)}</td>
              <td class="num">{euros(summary.month.revenueCents)}</td>
              <td class="num">{euros(summary.month.costCents)}</td>
              <td class="num">
                {euros(summary.month.marginCents)}
                <div class="sub">
                  {percent(
                    summary.month.marginCents,
                    summary.month.revenueCents,
                  )}
                </div>
              </td>
              <td>
                <Badge tone={HEALTH[summary.health].tone}>
                  {HEALTH[summary.health].label}
                </Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const variantA: Variant = {
  key: "A",
  name: "Sobre",

  overview(props) {
    const frame = props;
    const total = totalOf(props.usage.rows);
    const providers = totalsBy(props.usage.rows, (row) => row.provider);
    const operator = operatorMonth(props.month);
    const alerts = alertsOf(props.clients);
    return (
      <Shell
        frame={frame}
        screen="overview"
        title="Vue d'ensemble"
        actions={
          <MonthPager
            frame={frame}
            path="/"
            month={props.month}
            months={props.months.map((m) => m.month)}
          />
        }
      >
        <section class="stats">
          <Stat
            label="Crédits consommés"
            value={euros(operator.revenueCents)}
            hint={`${formatCount(operator.copies)} copies facturées`}
          />
          <Stat
            label="Coût fournisseurs"
            value={euros(operator.costCents)}
            hint={`${formatUsd(total.costMicroUsd)} USD au taux fictif`}
          />
          <Stat
            label="Marge"
            value={euros(operator.marginCents)}
            hint={percent(operator.marginCents, operator.revenueCents)}
            tone="good"
          />
          <Stat
            label="Appels"
            value={formatCount(total.calls)}
            hint={`${formatCount(total.failedCalls)} en échec, ${formatCount(total.callsWithoutPrice)} sans prix`}
            tone={total.callsWithoutPrice > 0 ? "warn" : undefined}
          />
        </section>

        <h2>À traiter</h2>
        <ul class="todo">
          {alerts.map((alert) => (
            <li class={`todo-${alert.level}`}>
              <a href={href(frame, alert.path)}>{alert.title}</a>
              <span>{alert.detail}</span>
            </li>
          ))}
        </ul>

        <h2>Clients, {monthLabel(props.month)}</h2>
        <ClientsTable
          frame={frame}
          clients={props.clients}
          month={props.month}
        />

        <h2>Coût par fournisseur, {monthLabel(props.month)}</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Fournisseur</th>
                <th class="num">Appels</th>
                <th class="num">Sans prix</th>
                <th class="num">En échec</th>
                <th class="num">Coût (USD)</th>
              </tr>
            </thead>
            <tbody>
              {providers.map(({ key, totals }) => (
                <tr>
                  <td>{PROVIDER_LABELS[key]}</td>
                  <td class="num">{formatCount(totals.calls)}</td>
                  <td class="num">
                    <Flagged value={totals.callsWithoutPrice} />
                  </td>
                  <td class="num">
                    <Flagged value={totals.failedCalls} />
                  </td>
                  <td class="num">{formatUsd(totals.costMicroUsd)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th>Total</th>
                <td class="num">{formatCount(total.calls)}</td>
                <td class="num">{formatCount(total.callsWithoutPrice)}</td>
                <td class="num">{formatCount(total.failedCalls)}</td>
                <td class="num">{formatUsd(total.costMicroUsd)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p class="hint">
          Grille de prix en service : <code>{props.priceList.version}</code>.
          Montants en euros convertis au taux fictif du prototype.
        </p>
      </Shell>
    );
  },

  clients(props) {
    const frame = props;
    const unpaid = props.clients.reduce((sum, c) => sum + c.unpaidCents, 0);
    return (
      <Shell
        frame={frame}
        screen="clients"
        title="Clients"
        actions={
          <>
            <MonthPager
              frame={frame}
              path="/clients"
              month={props.month}
              months={props.months}
            />
            <a
              class="button"
              href={href(frame, "/clients", { stub: "new-client" })}
            >
              Nouveau client
            </a>
          </>
        }
      >
        <p class="lead">
          {props.clients.length} clients. Factures à encaisser :{" "}
          <strong>{euros(unpaid)}</strong>. Le solde se lit en crédits ; il
          descend chaque fin de mois du relevé de consommation.
        </p>
        <ClientsTable
          frame={frame}
          clients={props.clients}
          month={props.month}
        />

        <h2>Factures à encaisser</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>N°</th>
                <th>Client</th>
                <th>Émise le</th>
                <th>Échéance</th>
                <th class="num">Montant</th>
                <th>État</th>
                <th>Relances</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.clients.flatMap((summary) =>
                summary.invoices
                  .filter((invoice) => invoice.status !== "paid")
                  .map((invoice) => (
                    <tr>
                      <td>{invoice.number}</td>
                      <td>
                        <a
                          href={href(frame, `/clients/${summary.client.slug}`)}
                        >
                          {summary.client.name}
                        </a>
                      </td>
                      <td>{dayLabel(invoice.issuedOn)}</td>
                      <td>{dayLabel(invoice.dueOn)}</td>
                      <td class="num">{euros(invoice.amountCents)}</td>
                      <td>
                        <Badge
                          tone={invoice.status === "overdue" ? "error" : "warn"}
                        >
                          {INVOICE_STATUS_LABELS[invoice.status]}
                        </Badge>
                      </td>
                      <td>
                        {invoice.reminders.length === 0
                          ? "aucune"
                          : `${invoice.reminders.length}, dernière le ${dayLabel(invoice.reminders.at(-1) ?? "")}`}
                      </td>
                      <td class="actions">
                        <a
                          class="button secondary small"
                          href={href(frame, "/clients", { stub: "remind" })}
                        >
                          Relancer
                        </a>
                      </td>
                    </tr>
                  )),
              )}
            </tbody>
          </table>
        </div>
      </Shell>
    );
  },

  client(props) {
    const frame = props;
    const { client } = props.summary;
    const shown = props.statement.slice(0, 12);
    const statementTotal = props.statement.reduce(
      (sum, line) => sum + line.creditsHundredths,
      0,
    );
    return (
      <Shell
        frame={frame}
        screen="clients"
        title={client.name}
        crumbs={[{ label: "Clients", path: "/clients" }]}
        actions={
          <>
            <a
              class="button secondary"
              href={href(frame, `/clients/${client.slug}`, { stub: "adjust" })}
            >
              Ajuster le solde
            </a>
            <a
              class="button"
              href={href(frame, `/clients/${client.slug}`, { stub: "credit" })}
            >
              Vendre des crédits
            </a>
          </>
        }
      >
        <p class="lead">
          <Badge tone={HEALTH[props.summary.health].tone}>
            {HEALTH[props.summary.health].label}
          </Badge>{" "}
          Client depuis le {dayLabel(client.since)}, factures à{" "}
          <code>{client.contact}</code>.
        </p>
        <section class="stats">
          <Stat
            label="Solde"
            value={`${credits(props.summary.balanceHundredths, 0)} crédits`}
            hint={
              props.summary.balanceHundredths < 0
                ? "négatif : à refacturer"
                : `environ ${props.summary.monthsLeft.toFixed(1).replace(".", ",")} mois`
            }
            tone={props.summary.balanceHundredths < 0 ? "warn" : undefined}
          />
          <Stat
            label="Tarif"
            value={`×${client.multiple}`}
            hint="le coût des copies facturées"
          />
          <Stat
            label="Prix du crédit"
            value={euros(client.creditPriceCents)}
            hint={`soit ${euros(Math.round(client.creditPriceCents / client.multiple))} de coût par crédit`}
          />
          <Stat
            label={`Consommé en ${monthLabel(props.month)}`}
            value={`${credits(props.summary.month.creditsHundredths, 0)} crédits`}
            hint={`${euros(props.summary.month.revenueCents)}, marge ${euros(props.summary.month.marginCents)}`}
          />
        </section>

        <h2>Apps</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>App</th>
                <th>Facturée</th>
                <th>Clé active</th>
                <th class="num">Copies ce mois-ci</th>
              </tr>
            </thead>
            <tbody>
              {client.apps.map((app) => {
                const key = props.keys.find(
                  (k) => k.app === app.app && k.revokedAt === null,
                );
                return (
                  <tr>
                    <td>
                      <code>{app.app}</code>
                    </td>
                    <td>{app.billed ? "oui" : "non (préproduction)"}</td>
                    <td>
                      {key === undefined
                        ? "aucune"
                        : `n° ${key.id}, du ${dayLabel(key.createdAt)}`}
                    </td>
                    <td class="num">{formatCount(app.copies[5] ?? 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <h2>Factures</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>N°</th>
                <th>Émise le</th>
                <th>Échéance</th>
                <th class="num">Crédits</th>
                <th class="num">Montant</th>
                <th>État</th>
                <th>Relances</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.summary.invoices.map((invoice) => (
                <tr>
                  <td>
                    <a
                      href={href(frame, `/clients/${client.slug}`, {
                        stub: "invoice",
                      })}
                    >
                      {invoice.number}
                    </a>
                  </td>
                  <td>{dayLabel(invoice.issuedOn)}</td>
                  <td>{dayLabel(invoice.dueOn)}</td>
                  <td class="num">{credits(invoice.creditsHundredths, 0)}</td>
                  <td class="num">{euros(invoice.amountCents)}</td>
                  <td>
                    <Badge
                      tone={
                        invoice.status === "paid"
                          ? "ok"
                          : invoice.status === "overdue"
                            ? "error"
                            : "warn"
                      }
                    >
                      {INVOICE_STATUS_LABELS[invoice.status]}
                    </Badge>
                    {invoice.paidOn !== null && (
                      <div class="sub">le {dayLabel(invoice.paidOn)}</div>
                    )}
                  </td>
                  <td>
                    {invoice.reminders.length === 0
                      ? "aucune"
                      : `${invoice.reminders.length}, dernière le ${dayLabel(invoice.reminders.at(-1) ?? "")}`}
                  </td>
                  <td class="actions">
                    {invoice.status !== "paid" && (
                      <>
                        <a
                          class="button secondary small"
                          href={href(frame, `/clients/${client.slug}`, {
                            stub: "remind",
                          })}
                        >
                          Relancer
                        </a>
                        <a
                          class="button secondary small"
                          href={href(frame, `/clients/${client.slug}`, {
                            stub: "paid",
                          })}
                        >
                          Payée
                        </a>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h2>Mouvements de crédits</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Nature</th>
                <th>Libellé</th>
                <th class="num">Crédits</th>
                <th class="num">Solde après</th>
              </tr>
            </thead>
            <tbody>
              {props.ledger.map((move) => (
                <tr>
                  <td class="nowrap">{dayLabel(move.on)}</td>
                  <td>{LEDGER_KIND_LABELS[move.kind]}</td>
                  <td>{move.label}</td>
                  <td
                    class={`num${move.creditsHundredths < 0 ? "" : " positive"}`}
                  >
                    {signedCredits(move.creditsHundredths)}
                  </td>
                  <td
                    class={`num${move.balanceHundredths < 0 ? " negative" : ""}`}
                  >
                    {credits(move.balanceHundredths)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div class="section-head">
          <h2>Relevé de {monthLabel(props.month)}, par copie</h2>
          <div class="page-actions">
            <MonthPager
              frame={frame}
              path={`/clients/${client.slug}`}
              month={props.month}
              months={props.months}
            />
            <a
              class="button secondary"
              href={href(frame, `/clients/${client.slug}`, {
                month: props.month,
                stub: "statement",
              })}
            >
              Exporter le relevé
            </a>
          </div>
        </div>
        <div class="table-card">
          <table>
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
              {shown.map((line) => (
                <tr>
                  <td>
                    <code>{line.copy.copyRef}</code>
                  </td>
                  <td>
                    <code>{line.copy.app}</code>
                  </td>
                  <td class="num">
                    {line.copy.attempts > 1 ? (
                      <span class="flag">{line.copy.attempts}</span>
                    ) : (
                      "1"
                    )}
                  </td>
                  <td class="num">{credits(line.creditsHundredths)}</td>
                  <td class="num">{euros(line.amountCents)}</td>
                  <td class="nowrap">{formatDateTime(line.copy.lastCallAt)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colspan={3}>
                  {formatCount(props.statement.length)} copies (
                  {formatCount(props.statement.length - shown.length)} non
                  affichées)
                </th>
                <td class="num">{credits(statementTotal)}</td>
                <td class="num">{euros(props.summary.month.revenueCents)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        <p class="hint">
          Seule la dernière tentative d'une copie est facturée ; les autres
          restent dans le coût.
        </p>
      </Shell>
    );
  },

  usage(props) {
    const frame = props;
    const apps = totalsBy(props.usage.rows, (row) => row.app);
    const models = totalsBy(
      props.usage.rows,
      (row) => `${row.provider}\u0000${row.model ?? ""}`,
    );
    const clientOf = (app: string) =>
      props.clients.find((c) => c.apps.some((a) => a.app === app));
    return (
      <Shell
        frame={frame}
        screen="usage"
        title="Consommation"
        actions={
          <>
            <MonthPager
              frame={frame}
              path="/usage"
              month={props.month}
              months={props.months.map((m) => m.month)}
            />
            <a
              class="button secondary"
              href={href(frame, "/usage", {
                month: props.month,
                stub: "export",
              })}
            >
              Exporter (TSV)
            </a>
          </>
        }
      >
        <h2>Par app</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>App</th>
                <th>Client</th>
                <th class="num">Appels</th>
                <th class="num">Sans prix</th>
                <th class="num">En échec</th>
                <th class="num">Coût (USD)</th>
              </tr>
            </thead>
            <tbody>
              {apps.map(({ key, totals }) => {
                const client = clientOf(key);
                return (
                  <tr>
                    <td>
                      <code>{key}</code>
                    </td>
                    <td>
                      {client === undefined ? (
                        <Badge tone="warn">sans client</Badge>
                      ) : (
                        <a href={href(frame, `/clients/${client.slug}`)}>
                          {client.name}
                        </a>
                      )}
                    </td>
                    <td class="num">{formatCount(totals.calls)}</td>
                    <td class="num">
                      <Flagged value={totals.callsWithoutPrice} />
                    </td>
                    <td class="num">
                      <Flagged value={totals.failedCalls} />
                    </td>
                    <td class="num">{formatUsd(totals.costMicroUsd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <h2>Par fournisseur et modèle</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Fournisseur</th>
                <th>Modèle</th>
                <th class="num">Appels</th>
                <th class="num">Tokens en entrée</th>
                <th class="num">Tokens en sortie</th>
                <th class="num">Pages</th>
                <th class="num">Sans prix</th>
                <th class="num">En échec</th>
                <th class="num">Coût (USD)</th>
              </tr>
            </thead>
            <tbody>
              {models.map(({ key, totals }) => {
                const [provider, model] = key.split("\u0000");
                return (
                  <tr>
                    <td>{PROVIDER_LABELS[provider as Provider]}</td>
                    <td>
                      <code>{model}</code>
                    </td>
                    <td class="num">{formatCount(totals.calls)}</td>
                    <td class="num">{formatCount(totals.inputTokens)}</td>
                    <td class="num">{formatCount(totals.outputTokens)}</td>
                    <td class="num">{formatCount(totals.units)}</td>
                    <td class="num">
                      <Flagged value={totals.callsWithoutPrice} />
                    </td>
                    <td class="num">
                      <Flagged value={totals.failedCalls} />
                    </td>
                    <td class="num">{formatUsd(totals.costMicroUsd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <h2>Par mois</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Mois</th>
                <th class="num">Appels</th>
                <th class="num">Sans prix</th>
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
                    <a href={href(frame, "/usage", { month: month.month })}>
                      {monthLabel(month.month)}
                    </a>
                  </td>
                  <td class="num">{formatCount(month.calls)}</td>
                  <td class="num">
                    <Flagged value={month.callsWithoutPrice} />
                  </td>
                  <td class="num">
                    <Flagged value={month.failedCalls} />
                  </td>
                  <td class="num">{formatUsd(month.costMicroUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h2 id="copies">Par copie</h2>
        <form method="get" action="/usage#copies" class="inline">
          <input type="hidden" name="variant" value={frame.variant} />
          <input type="hidden" name="month" value={props.month} />
          <input
            name="ref"
            value={props.ref ?? ""}
            placeholder="Tout ou partie d'une référence de copie"
            spellcheck={false}
            autocomplete="off"
          />
          <button type="submit" class="secondary">
            Chercher
          </button>
        </form>
        <div class="table-card">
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
              </tr>
            </thead>
            <tbody>
              {props.copies.copies.slice(0, 15).map((copy) => (
                <tr>
                  <td>
                    <code>{copy.copyRef}</code>
                  </td>
                  <td>
                    <code>{copy.app}</code>
                  </td>
                  <td class="num">{formatCount(copy.attempts)}</td>
                  <td class="num">{formatCount(copy.calls)}</td>
                  <td class="num">
                    <Flagged value={copy.failedCalls} />
                  </td>
                  <td class="num">{formatUsd(copy.costMicroUsd)}</td>
                  <td class="nowrap">{formatDateTime(copy.lastCallAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="hint">
          Les 15 copies les plus récentes ; cherchez une référence pour les
          autres.
        </p>
      </Shell>
    );
  },

  keys(props) {
    const frame = props;
    const clientOf = (app: string) =>
      props.clients.find((c) => c.apps.some((a) => a.app === app));
    return (
      <Shell
        frame={frame}
        screen="keys"
        title={props.created === null ? "Clés d'app" : "Nouvelle clé d'app"}
      >
        {props.created !== null ? (
          <div class="card once">
            <p class="notice notice-success">
              Clé n° {props.created.id} créée pour{" "}
              <code>{props.created.app}</code>.
            </p>
            <p>
              <strong>
                Copiez-la maintenant : elle ne sera plus affichée.
              </strong>{" "}
              La passerelle n'en garde qu'une empreinte.
            </p>
            <p class="secret">
              <code>{props.created.key}</code>
              <span class="button secondary">Copier</span>
            </p>
            <p>
              <a class="button" href={href(frame, "/keys")}>
                J'ai copié la clé
              </a>
            </p>
          </div>
        ) : (
          <>
            <p class="lead">
              Une clé par app et par environnement. Rotation : créez la nouvelle
              clé, passez l'app dessus, révoquez l'ancienne.
            </p>
            {props.revoking !== null && (
              <div class="card confirm">
                <p>
                  <strong>
                    Révoquer la clé n° {props.revoking.id} de{" "}
                    <code>{props.revoking.app}</code> ?
                  </strong>{" "}
                  Les appels qui la présentent seront refusés aussitôt.
                </p>
                <p class="row">
                  <a class="button danger" href={href(frame, "/keys")}>
                    Révoquer
                  </a>
                  <a class="button secondary" href={href(frame, "/keys")}>
                    Annuler
                  </a>
                </p>
              </div>
            )}
            <form method="get" action="/keys" class="inline card">
              <input type="hidden" name="variant" value={frame.variant} />
              <input type="hidden" name="created" value="1" />
              <label>
                App
                <input name="app" placeholder="cabinet-rive-prod" />
              </label>
              <button type="submit">Créer une clé</button>
            </form>
            <div class="table-card">
              <table>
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
                    <tr class={key.revokedAt === null ? undefined : "muted"}>
                      <td class="num">{key.id}</td>
                      <td>
                        <code>{key.app}</code>
                      </td>
                      <td>{clientOf(key.app)?.name ?? "aucun"}</td>
                      <td>{formatDateTime(key.createdAt)}</td>
                      <td>
                        {key.revokedAt === null ? (
                          <Badge tone="ok">active</Badge>
                        ) : (
                          `révoquée le ${formatDateTime(key.revokedAt)}`
                        )}
                      </td>
                      <td class="actions">
                        {key.revokedAt === null && (
                          <a
                            class="button danger small"
                            href={href(frame, "/keys", {
                              revoke: String(key.id),
                            })}
                          >
                            Révoquer
                          </a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Shell>
    );
  },

  prices(props) {
    const frame = props;
    return (
      <Shell frame={frame} screen="prices" title="Grille de prix">
        <p class="lead">
          Version <code>{props.priceList.version}</code>, en{" "}
          {props.priceList.currency}, {props.priceList.models.length} modèles.
          Lecture seule : la grille se modifie dans le fichier de l'opérateur,
          puis la passerelle redémarre.
        </p>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Fournisseur</th>
                <th>Modèle</th>
                <th class="num">Entrée</th>
                <th class="num">Entrée en cache</th>
                <th class="num">Sortie</th>
                <th class="num">Par page</th>
                <th>Relevé le</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {props.priceList.models.map((price) => (
                <tr>
                  <td>{PROVIDER_LABELS[price.provider]}</td>
                  <td>
                    <code>{price.model}</code>
                  </td>
                  <td class="num">
                    {price.perMillionTokens
                      ? formatPrice(price.perMillionTokens.input)
                      : ""}
                  </td>
                  <td class="num">
                    {price.perMillionTokens?.cachedInput === undefined
                      ? price.perMillionTokens
                        ? "="
                        : ""
                      : formatPrice(price.perMillionTokens.cachedInput)}
                  </td>
                  <td class="num">
                    {price.perMillionTokens
                      ? formatPrice(price.perMillionTokens.output)
                      : ""}
                  </td>
                  <td class="num">
                    {price.perUnit ? formatPrice(price.perUnit.price) : ""}
                  </td>
                  <td class="nowrap">{price.checkedOn}</td>
                  <td>
                    {price.toConfirm ? (
                      <Badge tone="warn">à confirmer</Badge>
                    ) : (
                      <Badge tone="ok">confirmé</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="hint">
          USD par million de tokens, ou par page ; « = » : au prix de l'entrée.
        </p>
      </Shell>
    );
  },

  audit(props) {
    const frame = props;
    return (
      <Shell frame={frame} screen="audit" title="Journal">
        {props.chain.ok ? (
          <p class="notice notice-success">
            Chaîne intacte : {props.chain.entries} entrées vérifiées. Tête : n°{" "}
            {props.head?.seq}, empreinte{" "}
            <code class="hash">{props.head?.hash.slice(0, 16)}…</code>
          </p>
        ) : (
          <p class="notice notice-error">Chaîne rompue.</p>
        )}
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th class="num">N°</th>
                <th>Date</th>
                <th>Acteur</th>
                <th>Action</th>
                <th>Détails</th>
                <th>Empreinte</th>
              </tr>
            </thead>
            <tbody>
              {props.entries.map((entry) => (
                <tr>
                  <td class="num">{entry.seq}</td>
                  <td class="nowrap">{formatDateTime(entry.at)}</td>
                  <td>{ACTOR_LABELS[entry.actor] ?? entry.actor}</td>
                  <td>{AUDIT_LABELS[entry.action] ?? entry.action}</td>
                  <td>
                    {Object.entries(entry.details).map(([name, value]) => (
                      <span class="detail">
                        {name} = <code>{String(value)}</code>
                      </span>
                    ))}
                  </td>
                  <td>
                    <code class="hash">{entry.hash.slice(0, 12)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Shell>
    );
  },

  security(props) {
    const frame = props;
    return (
      <Shell frame={frame} screen="security" title="Sécurité">
        <p class="hint">
          Dernière vérification par passkey il y a moins de 15 minutes : les
          opérations sensibles passent sans nouvelle demande.
        </p>
        <h2>Passkeys</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Nom</th>
                <th>Ajoutée le</th>
                <th>Dernier usage</th>
                <th>Synchronisée</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.passkeys.map((passkey) => (
                <tr>
                  <td>{passkey.name}</td>
                  <td>{formatDateTime(passkey.createdAt)}</td>
                  <td>
                    {passkey.lastUsedAt === null
                      ? "jamais"
                      : formatDateTime(passkey.lastUsedAt)}
                  </td>
                  <td>{passkey.backedUp ? "oui" : "non"}</td>
                  <td class="actions">
                    <a
                      class="button danger small"
                      href={href(frame, "/security")}
                    >
                      Retirer
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          <a
            class="button"
            href={href(frame, "/security", { stub: "add-passkey" })}
          >
            Ajouter une passkey
          </a>
        </p>
        <h2>Codes de secours</h2>
        <p>
          {props.recoveryCodesLeft} codes inutilisés sur 10.{" "}
          <a href={href(frame, "/security", { stub: "codes" })}>
            Générer de nouveaux codes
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
        stylesheet="variant-a.css"
        bodyClass="bare"
      >
        <main class="narrow">
          <p class="brand">
            metered <span>admin</span>
          </p>
          <h1>Connexion</h1>
          <div class="card">
            <p>Connectez-vous avec votre passkey.</p>
            <a class="button" href={href(frame, "/")}>
              Se connecter avec une passkey
            </a>
          </div>
          <details class="card" open={props.recoveryOpen}>
            <summary>Utiliser un code de secours</summary>
            <p class="hint">
              Un code sert une seule fois et ferme toutes les autres sessions.
            </p>
            <input placeholder="XXXX-XXXX-XXXX-XXXX" />
          </details>
          <p class="hint">
            Prototype : la passkey n'est pas demandée, le bouton ouvre l'admin.
          </p>
        </main>
      </ProtoDocument>
    );
  },
};

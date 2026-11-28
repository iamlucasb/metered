/** @jsxImportSource hono/jsx */
import type {
  ClientPrice,
  ClientRecord,
  ExchangeRate,
} from "../billing/clients";
import type {
  CreditNote,
  Invoice,
  Movement,
  MovementKind,
  StatementLine,
  WaitingReports,
} from "../billing/ledger";
import type { MonthMargin } from "../billing/margin";
import type { ReminderKind, ReminderListing } from "../billing/reminders";
import {
  formatCents,
  formatCredits,
  formatDateTime,
  formatDay,
  formatEuros,
  formatMultiple,
  formatRate,
  formatUsd,
  monthLabel,
} from "./format";
import { ActionForm, type Notice, Page, type PageSession } from "./layout";
import { MonthPicker, Stat } from "./usage-views";

// The screens of the clients and their credits (ADR 0018, ADR 0020), in
// French. Credits in hundredths, euros in micro-euros or cents, shown with
// two decimals; every change needs a recent passkey check.

const RECENT_HINT =
  "Chaque modification demande une vérification par passkey de moins de 15 minutes et s'inscrit au journal.";

/** A client with what the list shows of it. */
export type ClientRow = {
  readonly client: ClientRecord;
  readonly balanceHundredths: number;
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

function BalanceBadge(props: { client: ClientRecord; balance: number }) {
  if (props.balance <= 0) {
    return <span class="badge badge-error">épuisé</span>;
  }
  if (props.balance < props.client.lowBalanceThresholdHundredths) {
    return <span class="badge badge-warn">sous le seuil</span>;
  }
  return null;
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
            <code>{w.app}</code> : {w.reports} copie(s), car{" "}
            {WAITING_REASONS[w.reason]}.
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

function ClientFields(props: { client?: ClientRecord }) {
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
  waiting: readonly WaitingReports[];
  /** The gateway could not be read: no real cost, no margin. */
  usageMissing: boolean;
  notice?: Notice | null;
}) {
  return (
    <Page
      title="Clients"
      screen="clients"
      session={props.session}
      notice={props.notice}
    >
      <div class="toolbar spaced">
        <MonthPicker
          action="/clients"
          month={props.month}
          months={props.months}
        />
      </div>
      {props.usageMissing && (
        <p class="notice notice-error">
          La passerelle n'a pas pu être lue : le coût réel et la marge manquent.
        </p>
      )}
      <WaitingNotice
        waiting={props.waiting.filter((w) => w.clientId === null)}
      />
      {props.rows.length === 0 ? (
        <p class="empty">Aucun client.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Client</th>
              <th>Apps</th>
              <th class="num">Solde (crédits)</th>
              <th class="num">Consommé (crédits)</th>
              <th class="num">Consommé (€)</th>
              <th class="num">Coût réel (€)</th>
              <th class="num">Marge (€)</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map(({ client, balanceHundredths, margin }) => (
              <tr class={client.active ? undefined : "muted"}>
                <td>
                  <a href={`/clients/${client.id}`}>{client.name}</a>
                  {!client.active && " (inactif)"}
                </td>
                <td>
                  {client.apps.map((app) => (
                    <div>
                      <code>{app}</code>
                    </div>
                  ))}
                </td>
                <td class="num">
                  <Credits hundredths={balanceHundredths} />{" "}
                  <BalanceBadge client={client} balance={balanceHundredths} />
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
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p class="hint">
        Consommé : les crédits débités en {monthLabel(props.month)},
        remboursements déduits, et leur valeur au prix du crédit du client. Coût
        réel : tous les appels des apps du client ce mois-ci (tentatives en
        échec, copies jamais signalées et appels internes compris), au taux USD
        → EUR en vigueur à la fin du mois.
      </p>

      <h2>Nouveau client</h2>
      <p class="hint">{RECENT_HINT}</p>
      <ActionForm
        action="/clients"
        csrfToken={props.session.csrfToken}
        needsRecentCheck
        class="inline card"
      >
        <ClientFields />
        <button type="submit">Créer le client</button>
      </ActionForm>
    </Page>
  );
}

const REMINDER_LABELS: Record<ReminderKind, string> = {
  invoice_30: "Facture impayée à 30 jours",
  invoice_45: "Facture impayée à 45 jours",
  invoice_60: "Facture impayée à 60 jours",
  low_balance: "Solde sous le seuil",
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
    <nav class="tabs">
      <a class="tab tab-back" href="/clients">
        ← Clients
      </a>
      {tabs.map((tab) => (
        <a
          class="tab"
          href={tab.href}
          aria-current={tab.key === props.current ? "page" : undefined}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}

export function ClientView(props: {
  session: PageSession;
  client: ClientRecord;
  balanceHundredths: number;
  month: string;
  margin: MonthMargin | null;
  prices: readonly ClientPrice[];
  invoices: readonly Invoice[];
  creditNotes: readonly CreditNote[];
  reminders: readonly ReminderListing[];
  waiting: readonly WaitingReports[];
  /** Apps with an active key and no client; null when the gateway could not be read. */
  freeApps: readonly string[] | null;
  /** The idempotency key of the adjustment form. */
  adjustmentKey: string;
  today: string;
  notice?: Notice | null;
}) {
  const { client, session } = props;
  const base = `/clients/${client.id}`;
  const price = props.prices[0];
  return (
    <Page
      title={client.name}
      screen="clients"
      session={session}
      notice={props.notice}
    >
      <ClientTabs client={client} current="summary" />
      <section class="stats">
        <Stat
          label="Solde (crédits)"
          value={formatCredits(props.balanceHundredths)}
          flag={props.balanceHundredths < client.lowBalanceThresholdHundredths}
        />
        <Stat
          label="Seuil d'alerte (crédits)"
          value={formatCredits(client.lowBalanceThresholdHundredths)}
        />
        <Stat
          label={`Consommé, ${monthLabel(props.month)}`}
          value={`${formatCredits(props.margin?.debitedHundredths ?? 0)} cr. · ${formatEuros(props.margin?.valueMicroEur ?? 0)}`}
        />
        <Stat
          label={`Marge, ${monthLabel(props.month)}`}
          value={
            props.margin?.marginMicroEur == null
              ? "—"
              : formatEuros(props.margin.marginMicroEur)
          }
          flag={(props.margin?.marginMicroEur ?? 0) < 0}
        />
      </section>
      <WaitingNotice
        waiting={props.waiting}
        acceptKnownCost={{
          action: `${base}/accept-known-cost`,
          csrfToken: session.csrfToken,
        }}
      />
      <p class="hint">{RECENT_HINT}</p>

      <h2>Apps</h2>
      {client.apps.length === 0 ? (
        <p class="empty">
          Aucune app : les copies signalées par une app ne sont débitées qu'une
          fois l'app rattachée au client.
        </p>
      ) : (
        <table class="compact">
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
                    <button type="submit" class="danger">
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
        <p class="hint">
          Toutes les apps qui ont une clé active sont rattachées à un client.
          Créez la clé d'une nouvelle app dans « Clés d'app ».
        </p>
      ) : (
        <ActionForm
          action={`${base}/apps`}
          csrfToken={session.csrfToken}
          needsRecentCheck
          class="inline card"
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

      <h2>Tarif</h2>
      {price === undefined ? (
        <p class="notice notice-warn">
          Aucun tarif : les copies de ce client ne peuvent pas être débitées.
        </p>
      ) : (
        <p>
          En vigueur depuis le {formatDateTime(price.fromAt)} : coût réel{" "}
          <strong>{formatMultiple(price.costMultipleThousandths)}</strong>, un
          crédit à <strong>{formatEuros(price.creditPriceMicroEur)}</strong>.
        </p>
      )}
      {props.prices.length > 1 && (
        <details class="card">
          <summary>Versions précédentes</summary>
          <table class="compact">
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
                  <td class="num">{formatEuros(p.creditPriceMicroEur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      <ActionForm
        action={`${base}/prices`}
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline card"
      >
        <label>
          Multiple du coût réel
          <input
            name="costMultiple"
            required
            inputmode="decimal"
            placeholder={
              price === undefined
                ? "2,5"
                : formatMultiple(price.costMultipleThousandths).slice(2)
            }
          />
        </label>
        <label>
          Prix d'un crédit (€)
          <input
            name="creditPrice"
            required
            inputmode="decimal"
            placeholder={
              price === undefined
                ? "0,50"
                : formatEuros(price.creditPriceMicroEur).slice(0, -2)
            }
          />
        </label>
        <button type="submit">Nouveau tarif</button>
        <p class="hint">
          Il s'applique aux copies signalées à partir de maintenant ; les débits
          déjà faits gardent leur tarif.
        </p>
      </ActionForm>

      <h2>Factures</h2>
      <p class="hint">
        Les factures sont émises dans la plateforme de facturation électronique,
        jamais ici : l'admin n'en garde que la référence. Une facture
        enregistrée accorde ses crédits ; sans paiement, des relances partent à
        30, 45 et 60 jours.
      </p>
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
              <tr>
                <td>
                  <code>{invoice.number}</code>
                </td>
                <td>{formatDay(invoice.issuedOn)}</td>
                <td class="num">{formatCents(invoice.amountCents)}</td>
                <td class="num">{formatCredits(invoice.creditsHundredths)}</td>
                <td>
                  {invoice.paidOn === null ? (
                    <ActionForm
                      action={`${base}/invoices/${invoice.id}/paid`}
                      csrfToken={session.csrfToken}
                      needsRecentCheck
                      class="inline"
                    >
                      <input
                        name="paidOn"
                        type="date"
                        required
                        value={props.today}
                      />
                      <button type="submit" class="secondary">
                        Marquer payée
                      </button>
                    </ActionForm>
                  ) : (
                    <span class="badge badge-ok">
                      le {formatDay(invoice.paidOn)}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ActionForm
        action={`${base}/invoices`}
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline card"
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

      <h2>Ajustement</h2>
      <ActionForm
        action={`${base}/adjustments`}
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline card"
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
      </ActionForm>

      <h2>Avoirs</h2>
      <p class="hint">
        Un avoir émis dans la plateforme de facturation, pour des crédits
        remboursés en argent (fin de contrat) : ses crédits sortent du solde.
        Pour rendre le débit d'une copie, utilisez « Rembourser » dans le
        registre.
      </p>
      {props.creditNotes.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>N°</th>
              <th>Date</th>
              <th class="num">Montant</th>
              <th class="num">Crédits retirés</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {props.creditNotes.map((note) => (
              <tr>
                <td>
                  <code>{note.number}</code>
                </td>
                <td>{formatDay(note.issuedOn)}</td>
                <td class="num">{formatCents(note.amountCents)}</td>
                <td class="num">{formatCredits(note.creditsHundredths)}</td>
                <td>{note.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details class="card">
        <summary>Enregistrer un avoir</summary>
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
          <label class="wide">
            Note (obligatoire)
            <input name="note" required maxlength={500} />
          </label>
          <button type="submit">Enregistrer l'avoir</button>
        </ActionForm>
      </details>

      <h2>Relances et alertes</h2>
      {props.reminders.length === 0 ? (
        <p class="empty">Aucune.</p>
      ) : (
        <table class="compact">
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
                <td>{formatDateTime(reminder.createdAt)}</td>
                <td>
                  {REMINDER_LABELS[reminder.kind]}
                  {reminder.invoiceNumber !== null && (
                    <>
                      {" "}
                      <code>{reminder.invoiceNumber}</code>
                    </>
                  )}
                  {reminder.balanceHundredths !== null &&
                    ` (${formatCredits(reminder.balanceHundredths)} crédits)`}
                </td>
                <td>
                  {reminder.sentAt === null ? (
                    <span class="badge badge-warn">
                      en attente
                      {reminder.attempts > 0 &&
                        `, ${reminder.attempts} échec(s)`}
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

      <h2>Coordonnées</h2>
      <ActionForm
        action={base}
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline card"
      >
        <ClientFields client={client} />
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
      title={`${client.name} : registre`}
      screen="clients"
      session={session}
      notice={props.notice}
    >
      <ClientTabs client={client} current="ledger" />
      <p>
        Solde :{" "}
        <strong>{formatCredits(props.balanceHundredths)} crédits</strong>, la
        somme de tous les mouvements. Aucun mouvement ne se modifie ni ne
        s'efface : une erreur se corrige par un nouveau mouvement.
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
              <tr class={m.refunded ? "muted" : undefined}>
                <td class="num">{m.id}</td>
                <td class="nowrap">{formatDateTime(m.recordedAt)}</td>
                <td>
                  {MOVEMENT_LABELS[m.kind]}
                  {m.refunded && " (remboursée)"}
                </td>
                <td>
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
                        <button type="submit" class="danger">
                          Rendre {formatCredits(-m.hundredths)} crédits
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
        <p>
          <a href={`/clients/${client.id}/ledger?before=${oldest.id}`}>
            Mouvements plus anciens
          </a>
        </p>
      )}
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
      title={`${client.name} : relevé de ${monthLabel(props.month)}`}
      screen="clients"
      session={session}
    >
      <ClientTabs client={client} current="statement" />
      <div class="toolbar">
        <MonthPicker
          action={`/clients/${client.id}/statement`}
          month={props.month}
          months={props.months}
        />
        <a
          class="button secondary"
          href={`/clients/${client.id}/statement/export?month=${props.month}`}
        >
          Exporter le relevé (TSV)
        </a>
      </div>
      <section class="stats">
        <Stat label="Copies débitées" value={String(kept.length)} />
        <Stat
          label="Crédits débités"
          value={formatCredits(props.margin?.debitedHundredths ?? 0)}
        />
        <Stat
          label="Crédits débités (€)"
          value={formatEuros(props.margin?.valueMicroEur ?? 0)}
        />
        <Stat
          label="Marge (€)"
          value={
            props.margin?.marginMicroEur == null
              ? "—"
              : formatEuros(props.margin.marginMicroEur)
          }
          flag={(props.margin?.marginMicroEur ?? 0) < 0}
        />
      </section>
      {props.margin !== null && (
        <p class="hint">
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
              <th>App</th>
              <th>Copie</th>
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
                <td class="nowrap">{formatDateTime(line.at)}</td>
                <td>
                  <code>{line.app}</code>
                </td>
                <td>
                  <code title={`tentative ${line.attemptRef}`}>
                    {line.copyRef}
                  </code>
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
              <th colspan={4}>Total (hors copies remboursées)</th>
              <td class="num">{formatUsd(total((l) => l.costMicroUsd))}</td>
              <td class="num">{formatEuros(total((l) => l.costMicroEur))}</td>
              <td class="num">
                {formatCredits(total((l) => l.debitedHundredths))}
              </td>
              <td class="num">{formatEuros(total((l) => l.valueMicroEur))}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </Page>
  );
}

export function SettingsView(props: {
  session: PageSession;
  rates: readonly ExchangeRate[];
  mailer: string | null;
  operatorEmail: string | null;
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
      <p class="hint">{RECENT_HINT}</p>
      <h2>Taux USD → EUR</h2>
      <p class="hint">
        Les fournisseurs facturent en dollars ; le taux convertit le coût réel
        des copies en euros. Il est fixé à la main et s'applique aux copies
        signalées après lui ; les débits déjà faits gardent leur taux.
      </p>
      {current === undefined ? (
        <p class="notice notice-warn">
          Aucun taux : aucune copie ne peut être débitée.
        </p>
      ) : (
        <p>
          En vigueur depuis le {formatDateTime(current.fromAt)} :{" "}
          <strong>1 USD = {formatRate(current.microEurPerUsd)} €</strong>.
        </p>
      )}
      {older.length > 0 && (
        <table class="compact">
          <thead>
            <tr>
              <th>Depuis le</th>
              <th class="num">1 USD en €</th>
            </tr>
          </thead>
          <tbody>
            {older.map((rate) => (
              <tr class="muted">
                <td>{formatDateTime(rate.fromAt)}</td>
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
        class="inline card"
      >
        <label>
          1 USD en € (six décimales au plus)
          <input name="rate" required inputmode="decimal" placeholder="0,90" />
        </label>
        <button type="submit">Nouveau taux</button>
      </ActionForm>

      <h2>Envoi des mails</h2>
      {props.mailer === null ? (
        <p class="notice notice-warn">
          Aucun serveur SMTP : les relances attendent dans la file. Réglez{" "}
          <code>SMTP_HOST</code>, <code>MAIL_FROM</code> et{" "}
          <code>OPERATOR_EMAIL</code> dans l'environnement de l'admin, puis
          redémarrez-le.
        </p>
      ) : (
        <>
          <p>
            Serveur : <code>{props.mailer}</code>. Chaque relance part au mail
            de facturation du client, en copie à{" "}
            <code>{props.operatorEmail}</code>.
          </p>
          <ActionForm
            action="/settings/test-mail"
            csrfToken={session.csrfToken}
            needsRecentCheck
          >
            <button type="submit" class="secondary">
              Envoyer un mail de test
            </button>
          </ActionForm>
        </>
      )}
    </Page>
  );
}
